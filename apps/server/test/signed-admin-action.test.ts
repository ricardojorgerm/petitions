// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  challengePurpose,
  changeLimits,
  consumeChallenge,
  currentLimits,
  err,
  flushLogs,
  issueChallenge,
  minutesFrom,
  ok,
  signedAdminAction,
  startRenewal,
  type AdministratorSignature,
  type ChallengeClaim,
  type Result,
} from "@petitions/core";
import { limitsChallenge, randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { registerMember, waitForLockWaiter, type Member } from "@petitions/test-helpers/integration/actors";

describe("an administrator's action confirmed with a passkey", () => {
  let h: TestHarness;
  let admin: Member;
  let member: Member;
  beforeAll(async () => {
    h = await createHarness();
    admin = await registerMember(h);
    member = await registerMember(h);
    await h.context.storage.putAdministrator({ accountId: admin.accountId, setupPending: false, setupExpiresAt: null });
  });
  afterAll(() => h?.close());

  const request = { values: { anything: 1 }, expectedRevision: 0 };
  const action = async (overrides: {
    nonce: Uint8Array;
    signer?: Member;
    assertion?: unknown;
    recorded?: () => Promise<string | undefined>;
    run?: (signature: AdministratorSignature) => Promise<Result<string, string>>;
  }) =>
    signedAdminAction(h.context, {
      purpose: challengePurpose.limits,
      nonce: overrides.nonce,
      assertion:
        overrides.assertion ??
        h.fakeAssertion((overrides.signer ?? admin).credentialId, await limitsChallenge(request, overrides.nonce)),
      request,
      challenge: limitsChallenge,
      ...(overrides.recorded ? { recorded: overrides.recorded } : {}),
      run:
        overrides.run ??
        (async ({ claim }) => ((await h.context.storage.transaction(claim)) ? ok("done") : err("challenge-invalid"))),
    });

  it("answers an exact retry from its record before the passkey answer is looked at", async () => {
    const nonce = await issueChallenge(h.context, challengePurpose.limits);
    const run = vi.fn();
    const recorded = vi.fn(async () => "recorded");
    expect(await action({ nonce, assertion: {}, recorded, run })).toEqual(ok("recorded"));
    expect(recorded).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("uses the challenge up only after the active administrator's answer verifies", async () => {
    const nonce = await issueChallenge(h.context, challengePurpose.limits);
    expect(await action({ nonce, assertion: {} })).toEqual(err("assertion-invalid"));
    expect(await action({ nonce, assertion: h.fakeAssertion(admin.credentialId, randomBytes(32)) })).toEqual(
      err("assertion-invalid"),
    );
    expect(await action({ nonce, signer: member })).toEqual(err("not-administrator"));
    // None of those used it up; the first good answer does, and only once.
    expect(await action({ nonce })).toEqual(ok("done"));
    expect(await action({ nonce })).toEqual(err("challenge-invalid"));
  });

  it("refuses a challenge issued for another purpose, and leaves it for that purpose", async () => {
    const nonce = await issueChallenge(h.context, challengePurpose.renewal);
    expect(await action({ nonce })).toEqual(err("challenge-invalid"));
    expect(await consumeChallenge(h.context, nonce, challengePurpose.renewal)).toBe(true);
  });

  it("uses the challenge up inside the action's transaction, so a refused action leaves it usable", async () => {
    const nonce = await issueChallenge(h.context, challengePurpose.limits);
    const { values, revision } = await currentLimits(h.context);
    const change = (expectedRevision: number) => async (signature: AdministratorSignature) => {
      const changed = await changeLimits(h.context, { values, expectedRevision, ...signature });
      return changed.ok ? ok("changed") : changed;
    };
    expect(await action({ nonce, run: change(revision + 1) })).toEqual(err("limits-stale"));
    expect(await action({ nonce, run: change(revision) })).toEqual(ok("changed"));
    expect(await action({ nonce, run: change(revision + 1) })).toEqual(err("challenge-invalid"));
  });

  it.each([
    [
      "a limit change",
      "limits",
      async (claim: ChallengeClaim) => {
        const { values, revision: expectedRevision } = await currentLimits(h.context);
        return changeLimits(h.context, { values, expectedRevision, credentialId: "admin", evidence: "{}", claim });
      },
    ],
    [
      "a group renewal",
      "group-renewal",
      (claim: ChallengeClaim) =>
        startRenewal(h.context, { overlapDays: 30, closeAtSize: null, credentialId: "admin", evidence: "{}", claim }),
    ],
  ])("logs %s with its slot, even when the slot closes while the action is still open", async (_, kind, act) => {
    await h.closeSlot();
    const before = (await h.context.storage.listTransparency(0, 1000)).length;
    let reach!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const acting = act(async () => (reach(), await held, true));
    await reached;
    // The boundary passes with the action open: appending the slot waits for it, or its entry would come late.
    const later = minutesFrom(h.clock.now(), h.context.settings().slotMinutes);
    const flushing = flushLogs({ ...h.context, clock: { now: () => later } });
    await waitForLockWaiter(h, "anonymous-intake");
    release();
    expect((await acting).ok).toBe(true);
    await flushing;
    expect((await h.context.storage.listTransparency(before, 1000)).map((row) => row.kind)).toEqual([kind]);
  });

  it("refuses an action whose passkey was removed, or whose administrator stepped down, after its answer verified", async () => {
    const credential = (await h.context.storage.getCredential(admin.credentialId))!;
    const active = { accountId: admin.accountId, setupPending: false, setupExpiresAt: null };
    const meanwhile = [
      () => h.context.storage.deleteCredential(admin.credentialId),
      () => h.context.storage.putAdministrator({ ...active, setupPending: true }),
    ];
    for (const change of meanwhile) {
      const nonce = await issueChallenge(h.context, challengePurpose.limits);
      const run = async ({ claim }: AdministratorSignature) => {
        await change();
        return (await h.context.storage.transaction(claim)) ? ok("done") : err("challenge-invalid");
      };
      try {
        expect(await action({ nonce, run })).toEqual(err("challenge-invalid"));
      } finally {
        if (!(await h.context.storage.getCredential(admin.credentialId)))
          await h.context.storage.insertCredential(credential);
        await h.context.storage.putAdministrator(active);
      }
    }
  });

  it("refuses to report success for an action that did not claim its challenge", async () => {
    const nonce = await issueChallenge(h.context, challengePurpose.limits);
    await expect(action({ nonce, run: async () => ok("unclaimed") })).rejects.toThrow("claim its challenge");
  });
});

describe("challenge purposes", () => {
  it("scope a petition's purpose only to a petition id", () => {
    const id = crypto.randomUUID();
    expect(challengePurpose.lifecycle(id)).toBe(`lifecycle:${id}`);
    for (const scope of ["site", "batch", "renewal", `${id}:x`, ""])
      expect(() => challengePurpose.lifecycle(scope)).toThrow(RangeError);
    expect(() => challengePurpose.module("Not:valid")).toThrow(RangeError);
  });
});
