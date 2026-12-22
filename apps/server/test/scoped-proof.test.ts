// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowanceBatchHash, allowanceMessage, allowanceScope, randomBytes } from "@petitions/crypto";
import { createMembershipProof, DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import { currentEpoch, ensureTicketEpochs, issueAllowance, MEMBERS_GROUP } from "@petitions/core";
import { prepareTicket } from "../../../apps/client/src/protocol/ticket.ts";
import { verifyScopedProof } from "../../../packages/core/src/services/membership/scoped-proof.ts";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  artifacts,
  groupCommitments,
  nextBatch,
  registerMember,
  type Member,
} from "@petitions/test-helpers/integration/actors";

const expected = { scope: randomBytes(32), message: randomBytes(32) };
const prove = async (harness: TestHarness, member: Member) =>
  createMembershipProof({
    identitySecret: member.identitySecret,
    commitments: await groupCommitments(harness),
    treeDepth: DEFAULT_TREE_DEPTH,
    artifacts,
    ...expected,
  });

describe("verifyScopedProof", () => {
  let h: TestHarness;
  let member: Member;
  beforeAll(async () => {
    h = await createHarness();
    member = await registerMember(h);
    await registerMember(h);
    await registerMember(h);
    await nextBatch(h);
  });
  afterAll(() => h?.close());

  it("accepts a proof for exactly its scope and message, and refuses another scope or message", async () => {
    const proof = await prove(h, member);
    expect(await verifyScopedProof(h.context, MEMBERS_GROUP, proof, expected)).toMatchObject({ ok: true });
    const wrongScope = { ...expected, scope: randomBytes(32) };
    const wrongMessage = { ...expected, message: randomBytes(32) };
    for (const other of [wrongScope, wrongMessage])
      expect(await verifyScopedProof(h.context, MEMBERS_GROUP, proof, other)).toEqual({
        ok: false,
        error: "proof-invalid",
      });
  });

  it("keeps a root for the history window after a newer one replaced it, however old it was by then", async () => {
    const proof = await prove(h, member);
    const pastTheWindow = (h.context.config.windows.rootHistoryHours + 1) * 60;
    h.clock.advanceMinutes(pastTheWindow);
    await registerMember(h);
    await nextBatch(h);
    expect(await verifyScopedProof(h.context, MEMBERS_GROUP, proof, expected)).toMatchObject({ ok: true });
    h.clock.advanceMinutes(pastTheWindow);
    expect(await verifyScopedProof(h.context, MEMBERS_GROUP, proof, expected)).toEqual({
      ok: false,
      error: "root-expired",
    });
  });
});

describe("an epoch's own parameters", () => {
  let h: TestHarness;
  let member: Member;
  beforeAll(async () => {
    h = await createHarness();
    member = await registerMember(h);
    await registerMember(h);
    await registerMember(h);
    await nextBatch(h);
    await ensureTicketEpochs(h.context);
  });
  afterAll(() => h?.close());

  it("apply from the epoch's first moment, before the scheduler's next tick adopts them", async () => {
    const epoch = (await currentEpoch(h.context))!;
    const { ticketsPerDevicePerWeek } = epoch.protocol;
    // The settings in force are still the previous epoch's, with a smaller allowance.
    h.changeSettings({ ticketsPerDevicePerWeek: ticketsPerDevicePerWeek - 1 });
    const blinded = await Promise.all(
      Array.from(
        { length: ticketsPerDevicePerWeek },
        async () =>
          (await prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: epoch.keys.ticket.publicKeySpki }))
            .blinded,
      ),
    );
    const proof = await createMembershipProof({
      identitySecret: member.identitySecret,
      commitments: await groupCommitments(h),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts,
      scope: await allowanceScope(epoch.epochId, 0),
      message: await allowanceMessage(epoch.epochId, 0, await allowanceBatchHash(blinded)),
    });
    const issued = await issueAllowance(h.context, { epochId: epoch.epochId, slot: 0, proof, blinded });
    expect(issued.ok && issued.value.blindSignatures.length).toBe(ticketsPerDevicePerWeek);
  });

  it("refuse a root below the epoch's floor while the settings in force still have a lower one", async () => {
    const small = await createHarness();
    try {
      const member = await registerMember(small);
      await registerMember(small);
      await nextBatch(small);
      await ensureTicketEpochs(small.context);
      // Two members; the epoch's floor is the site's three, the previous epoch's was two.
      small.changeSettings({ anonymityFloor: 2 });
      expect(await verifyScopedProof(small.context, MEMBERS_GROUP, await prove(small, member), expected)).toEqual({
        ok: false,
        error: "root-below-floor",
      });
    } finally {
      await small.close();
    }
  });
});
