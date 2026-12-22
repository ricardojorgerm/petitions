// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureTicketEpochs,
  installAdministratorRecovery,
  MODERATION_POLICY_VERSION,
  publishPetition,
  runGroupBatch,
  today,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import {
  fromBase64Url,
  generateRecoveryCode,
  keyringWriteKeyPair,
  limitsChallenge,
  moderationBatchChallenge,
  moderationNoteHash,
  parseRecoveryCode,
  randomBytes,
  recoveryAuthKeyPair,
  recoveryWrappingKey,
  signKeyringWrite,
  signRecoveryChallenge,
  toBase64Url,
  unwrapAccountMasterKey,
  wrapAccountMasterKey,
} from "@petitions/crypto";
import { createHarness, type TestHarness, logged } from "@petitions/test-helpers/integration/harness";
import {
  preparePublish,
  publish,
  registerMember,
  type Member,
  type PublishedPetition,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { createAdministratorMaterial } from "../src/admin-material.ts";

const ORIGIN = "https://peticoes.test";

describe("the administrator account: bootstrap, handoff and bound actions", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let member: Member;
  let petition: PublishedPetition;
  const accountId = toBase64Url(randomBytes(32));

  const call = (method: string, path: string, cookie?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const passkeySession = (credentialId: string, account = accountId) =>
    sessionCookie(dependencies, { accountId: account, credentialId });
  const install = async () => {
    const { material, code } = await createAdministratorMaterial(accountId);
    await installAdministratorRecovery(harness.context, material);
    return code;
  };
  /** The ordinary "Use a recovery code" sign-in: returns the session cookie, or the error. */
  const recoverySignIn = async (code: string) => {
    const codeBytes = parseRecoveryCode(code)!;
    const keys = await recoveryAuthKeyPair(codeBytes);
    const { nonce } = (await (await call("POST", "/api/auth/recovery/nonce", undefined, {})).json()) as {
      nonce: string;
    };
    const response = await call("POST", "/api/auth/recovery", undefined, {
      nonce,
      publicKey: toBase64Url(keys.publicKey),
      signature: toBase64Url(await signRecoveryChallenge(keys, fromBase64Url(nonce))),
    });
    const body = (await response.json()) as { error?: string; recoveryWrap?: string };
    const cookie = /s=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
    return {
      status: response.status,
      error: body.error,
      recoveryWrap: body.recoveryWrap,
      cookie: cookie ? `s=${cookie}` : undefined,
    };
  };
  /** A passkey added on a browser during the handoff (registration itself is covered elsewhere). */
  const addPasskey = async () => {
    const credentialId = toBase64Url(randomBytes(16));
    const publicKey = randomBytes(77);
    await harness.context.storage.insertCredential({
      id: credentialId,
      accountId,
      publicKey,
      counter: 0,
      transports: [],
      prfCapable: true,
      createdDay: today(harness.context),
    });
    harness.credentials.set(credentialId, { credentialId, accountId, publicKey });
    return credentialId;
  };
  /** The browser's side of the handoff: unwrap with the printed code, make a new code, sign the write. */
  const handoffBody = async (printedCode: string, recoveryWrap: string) => {
    const amk = await unwrapAccountMasterKey(
      await recoveryWrappingKey(parseRecoveryCode(printedCode)!, accountId),
      fromBase64Url(recoveryWrap),
      accountId,
      { kind: "recovery" },
    );
    const newCode = generateRecoveryCode();
    const newBytes = parseRecoveryCode(newCode)!;
    const recovery = {
      wrap: toBase64Url(
        await wrapAccountMasterKey(await recoveryWrappingKey(newBytes, accountId), amk, accountId, {
          kind: "recovery",
        }),
      ),
      publicKey: toBase64Url((await recoveryAuthKeyPair(newBytes)).publicKey),
    };
    const revision = (await harness.context.storage.getKeyring(accountId))!.revision;
    const writeKeys = await keyringWriteKeyPair(amk, accountId);
    const writeSignature = toBase64Url(await signKeyringWrite(writeKeys, { accountId, revision, recovery }));
    return { newCode, body: { revision, recovery, writeSignature } };
  };
  /** One petition's decision, as the review page sends it: a batch of one, with its note. */
  const moderation = async (
    credentialId: string,
    overrides: Partial<{
      action: string;
      category: string | null;
      expectedRevision: number;
      note: string;
      nonce: string;
    }> = {},
  ) => {
    const cookie = passkeySession(credentialId);
    const nonce =
      overrides.nonce ??
      (
        (await (await call("POST", "/api/account/admin/moderation/batch/nonce", cookie, {})).json()) as {
          nonce: string;
        }
      ).nonce;
    const { action, category, expectedRevision, note } = {
      action: "block",
      category: "spam",
      expectedRevision: 0,
      note: "",
      ...overrides,
    };
    const items = [{ petitionId: petition.petitionId, expectedRevision }];
    const challenge = await moderationBatchChallenge(
      action,
      { items, category, policyVersion: MODERATION_POLICY_VERSION, noteHash: await moderationNoteHash(note) },
      fromBase64Url(nonce),
    );
    const response = await call("POST", "/api/account/admin/moderation/batch", cookie, {
      action,
      category,
      items,
      note,
      nonce,
      assertion: harness.fakeAssertion(credentialId, challenge),
    });
    const answer = (await response.json()) as { results?: { revision?: number; error?: string }[]; error?: string };
    return { nonce, status: response.status, body: answer.results?.[0] ?? answer };
  };

  beforeAll(async () => {
    harness = await createHarness();
    member = await registerMember(harness);
    await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await runGroupBatch(harness.context);
    petition = await publish(harness, member, { slug: "moderada" });
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    // The harness context verifies its fake passkey assertions.
    app = createApp({ ...dependencies, context: harness.context });
  });
  afterAll(() => harness.close());

  let adminCredential: string;

  it("signs in with the printed code through the ordinary recovery flow, but only to a restricted handoff", async () => {
    const code = await install();
    const signedIn = await recoverySignIn(code);
    expect(signedIn.status).toBe(200);
    expect(await (await call("GET", "/api/account/admin/status", signedIn.cookie)).json()).toEqual({
      administrator: false,
      setupPending: true,
      policyVersion: MODERATION_POLICY_VERSION,
    });
    // No role yet, and the printed code cannot be replaced the ordinary way.
    expect((await call("POST", "/api/account/admin/moderation/batch/nonce", signedIn.cookie, {})).status).toBe(403);
    const keyring = (await harness.context.storage.getKeyring(accountId))!;
    const ordinary = await call("PUT", "/api/account/keyring", signedIn.cookie, {
      revision: keyring.revision,
      recovery: { wrap: toBase64Url(randomBytes(48)), publicKey: toBase64Url(randomBytes(32)) },
      writeSignature: toBase64Url(randomBytes(64)),
    });
    expect(((await ordinary.json()) as { error: string }).error).toBe("setup-pending");

    // The handoff needs a session verified with the new passkey, not the printed code.
    const { body } = await handoffBody(code, signedIn.recoveryWrap!);
    expect(
      ((await (await call("POST", "/api/account/admin/handoff", signedIn.cookie, body)).json()) as { error: string })
        .error,
    ).toBe("session-stale");

    // Two browsers claim the same printed code; the first to finish wins and the other's passkey goes.
    adminCredential = await addPasskey();
    const otherBrowser = await addPasskey();
    const done = await call("POST", "/api/account/admin/handoff", passkeySession(adminCredential), body);
    expect(done.status).toBe(200);
    expect(await harness.context.storage.getCredential(otherBrowser)).toBeUndefined();
    expect(await harness.context.storage.getCredential(adminCredential)).toBeDefined();
    const rival = await handoffBody(code, signedIn.recoveryWrap!);
    expect(
      (
        (await (
          await call("POST", "/api/account/admin/handoff", passkeySession(adminCredential), rival.body)
        ).json()) as { error: string }
      ).error,
    ).toBe("setup-done");
    // A lost answer: the same request again succeeds.
    expect((await call("POST", "/api/account/admin/handoff", passkeySession(adminCredential), body)).status).toBe(200);

    // The printed code is dead, and so is the session it opened.
    expect((await recoverySignIn(code)).error).toBe("recovery-invalid");
    expect((await call("GET", "/api/account/admin/status", signedIn.cookie)).status).toBe(401);
    expect(
      await (await call("GET", "/api/account/admin/status", passkeySession(adminCredential))).json(),
    ).toMatchObject({
      administrator: true,
      setupPending: false,
    });
  });

  it("acts only with a fresh assertion bound to the whole action, against the current revision", async () => {
    const first = await moderation(adminCredential);
    expect(first).toMatchObject({ status: 200, body: { revision: 1 } });
    expect((await harness.context.storage.getPetition(petition.petitionId))!.moderation.signaturesBlocked).toBe(true);
    // An exact retry of the used nonce returns the recorded result, without a second action.
    expect(await moderation(adminCredential, { nonce: first.nonce })).toMatchObject({
      status: 200,
      body: { revision: 1 },
    });
    expect(await harness.context.storage.listModerationActions(petition.petitionId)).toHaveLength(1);
    // The same used nonce with any other body (here, a note) is refused.
    expect((await moderation(adminCredential, { nonce: first.nonce, note: "outra" })).body.error).toBe(
      "challenge-invalid",
    );
    // Built on an older revision.
    expect((await moderation(adminCredential, { action: "unpublish", category: "under-review" })).body.error).toBe(
      "moderation-stale",
    );
    // The note is part of what the passkey signed.
    const unpublished = await moderation(adminCredential, {
      action: "unpublish",
      category: "under-review",
      expectedRevision: 1,
      note: "Ver com calma.",
    });
    expect(unpublished.body).toMatchObject({ ok: true, revision: 2 });
    const [, second] = await harness.context.storage.listModerationActions(petition.petitionId);
    expect(second).toMatchObject({
      note: "Ver com calma.",
      credentialId: adminCredential,
      policyVersion: MODERATION_POLICY_VERSION,
    });
  });

  it("sets the limits with a bound assertion; they apply at once and are logged", async () => {
    const cookie = passkeySession(adminCredential);
    const { defaultLimits } = await import("@petitions/core");
    // Every limit goes in a change; the test moves the two caps and keeps the rest.
    const change = async (
      caps: { accountsPerDay: number | null; publicationsPerDay: number | null },
      expectedRevision: number,
    ) => {
      const values = { ...defaultLimits(harness.context), ...caps };
      const { nonce } = (await (await call("POST", "/api/account/admin/limits/nonce", cookie, {})).json()) as {
        nonce: string;
      };
      const challenge = await limitsChallenge({ values, expectedRevision }, fromBase64Url(nonce));
      const response = await call("POST", "/api/account/admin/limits", cookie, {
        values,
        expectedRevision,
        nonce,
        assertion: harness.fakeAssertion(adminCredential, challenge),
      });
      return { nonce, status: response.status, body: (await response.json()) as { revision?: number; error?: string } };
    };
    const initial = (await (await call("GET", "/api/account/admin/limits", cookie)).json()) as {
      limits: { values: Record<string, unknown>; revision: number };
      defaults: Record<string, unknown>;
      fields: { limits: Record<string, unknown>; protocol: Record<string, unknown> };
      today: { accounts: number; publications: number };
    };
    // The page gets every field's bounds and label, the next epoch's too, and a refused change is answered with its rule.
    expect(initial.fields.limits).toMatchObject({
      publicationsPerDay: { min: 1, nullable: true, label: "admin.limits.publications" },
    });
    expect(initial.fields.protocol).toMatchObject({
      anonymityFloor: { min: 2, max: 100_000, label: "admin.protocol.floor" },
      slotMinutes: { min: 1, max: 60, label: "admin.protocol.slot" },
    });
    const refused = await call("POST", "/api/account/admin/limits", cookie, {
      values: { ...defaultLimits(harness.context), exemptDomains: ["açores.pt"], guestTicketsPerAddressPerWeek: 11 },
      expectedRevision: 0,
      nonce: "AAAA",
      assertion: {},
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { message: string }).message).toBe(
      "Sem efeito.\n«Emails para assinar sem conta por caixa de correio por semana» não pode ser mais do que «Emails por caixa de correio por semana» (10).",
    );
    expect(initial.limits).toEqual({ values: initial.defaults, revision: 0 });
    expect(initial.limits.values).toMatchObject({ accountsPerDay: null, publicationsPerDay: null });
    // Today's counts so far: the cap of exactly that many means no more today.
    const set = await change(
      { accountsPerDay: initial.today.accounts, publicationsPerDay: initial.today.publications },
      0,
    );
    expect(set.body).toEqual({ revision: 1 });
    // The same change sent again (its answer was lost) answers as before and applies what is stored at once.
    const stored = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({ ...stored, values: { ...stored.values, timeZone: "Asia/Tokyo" } });
    const values = {
      ...defaultLimits(harness.context),
      accountsPerDay: initial.today.accounts,
      publicationsPerDay: initial.today.publications,
    };
    const challenge = await limitsChallenge({ values, expectedRevision: 0 }, fromBase64Url(set.nonce));
    const retried = await call("POST", "/api/account/admin/limits", cookie, {
      values,
      expectedRevision: 0,
      nonce: set.nonce,
      assertion: harness.fakeAssertion(adminCredential, challenge),
    });
    expect(await retried.json()).toEqual({ revision: 1 });
    expect(dependencies.context.settings().timeZone).toBe("Asia/Tokyo");
    await harness.context.storage.setSiteLimits(stored);
    await dependencies.refreshLimits();
    expect((await change({ accountsPerDay: 5, publicationsPerDay: null }, 0)).body.error).toBe("limits-stale");
    // A cookie alone does nothing.
    expect(
      (
        await call("POST", "/api/account/admin/limits", cookie, {
          values: { accountsPerDay: 1, publicationsPerDay: 1 },
          expectedRevision: 1,
          nonce: set.nonce,
          assertion: {},
        })
      ).status,
    ).toBe(400);

    // Publication is refused as the day's limit while the cap holds (account creation: account-security.test.ts).
    const blocked = (await preparePublish(harness, member, { slug: "travada" })).request;
    expect((await harness.context.storage.getSiteLimits()).values.publicationsPerDay).toBe(initial.today.publications);
    const { publishPetition } = await import("@petitions/core");
    expect(await publishPetition(harness.context, blocked)).toEqual({ ok: false, error: "publications-full" });

    // Off again; the log has both changes, with the values and the day.
    expect((await change({ accountsPerDay: null, publicationsPerDay: null }, 1)).body).toEqual({ revision: 2 });
    expect((await publishPetition(harness.context, blocked)).ok).toBe(true);
    await harness.closeSlot();
    const limits = await logged(harness, "limits");
    // Both in one slot, so in hash order.
    expect(limits).toHaveLength(2);
    expect(limits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountsPerDay: initial.today.accounts,
          publicationsPerDay: initial.today.publications,
        }),
        expect.objectContaining({ accountsPerDay: null, publicationsPerDay: null }),
      ]),
    );
    expect((await harness.context.storage.listLimitChanges(10))[0]).toMatchObject({
      credentialId: adminCredential,
      revision: 2,
    });
  });

  // Assertions signed by other passkeys or for other actions are signed-admin-action.test.ts's.
  it("lets any account read its admin status, and only the administrator ask for an action's nonce", async () => {
    const memberSession = passkeySession(member.credentialId, member.accountId);
    expect((await call("GET", "/api/account/admin/status", memberSession)).status).toBe(200);
    const nonce = "/api/account/admin/moderation/batch/nonce";
    expect((await call("POST", nonce, memberSession, {})).status).toBe(403);
    expect((await call("POST", nonce, passkeySession(adminCredential), {})).status).toBe(200);
  });

  it("cannot be deleted from the web", async () => {
    const response = await call("DELETE", "/api/account", passkeySession(adminCredential));
    expect(((await response.json()) as { error: string }).error).toBe("administrator-account");
    expect(await harness.context.storage.getAdministrator()).toMatchObject({ accountId });
  });

  it("never authors", async () => {
    const administrator: Member = {
      accountId,
      credentialId: adminCredential,
      credentialPublicKey: harness.credentials.get(adminCredential)!.publicKey,
      accountMasterKey: randomBytes(32),
      identitySecret: randomBytes(32),
      commitment: "0",
    };
    const prepared = await preparePublish(harness, administrator, { slug: "do-administrador" });
    expect(await publishPetition(harness.context, prepared.request)).toEqual({
      ok: false,
      error: "administrator-cannot-author",
    });
  });

  it("issues a new code on a second run (removing every passkey), and the code expires unused after a day", async () => {
    const code = await install();
    expect(await harness.context.storage.getCredential(adminCredential)).toBeUndefined();
    harness.clock.advanceMinutes(24 * 60 + 2 * harness.context.settings().slotMinutes);
    harness.clock.advanceMinutes(24 * 60 + 1);
    expect((await recoverySignIn(code)).error).toBe("recovery-invalid");
    const fresh = await install();
    expect((await recoverySignIn(fresh)).status).toBe(200);
  });
});
