// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import {
  blindTicket,
  importTicketPublicKey,
  randomBytes,
  recoveryAuthKeyPair,
  sha256,
  signRecoveryChallenge,
  toBase64Url,
  utf8,
} from "@petitions/crypto";
import { currentEpoch, ensureTicketEpochs, issueWithEmail, type Storage } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  nextBatch,
  publish,
  registerMember,
  reportBody,
  signedKeyringWrite,
  type Member,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("authorization, atomic writes and abuse controls", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    harness = await createHarness();
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp(dependencies);
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());
  const cookie = (member: Member, age = 0, recoveryPublicKey?: string) =>
    sessionCookie(dependencies, member, { minutesAgo: age, recovery: recoveryPublicKey });
  const call = (path: string, method: string, session?: string, body?: unknown, target = app) =>
    target.request(path, {
      method,
      headers: {
        origin: "https://peticoes.test",
        ...(session ? { cookie: session } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  it("logs only method, route pattern and status on unhandled errors", async () => {
    const logs: string[] = [];
    const target = createApp(dependencies, (line) => logs.push(line), {
      registerExtraRoutes: (extra) =>
        extra
          .get("/fault/:id", () => {
            throw Object.assign(new Error("secret body"), { name: "request-data-name" });
          })
          .get("/answered/:id", (c) => c.text("bad", 503)),
    });
    const response = await target.request("/fault/private-id?email=private@example.org");
    expect(response.status).toBe(500);
    expect(logs).toEqual(["GET /fault/:id 500"]);
    logs.length = 0;
    expect((await target.request("/answered/private-id")).status).toBe(503);
    expect(logs).toEqual(["GET /answered/:id 503"]);
  });

  it("displays the release undertaking and rejects unknown versions", async () => {
    expect((await call("/ajuda/compromisso?versao=unknown", "GET")).status).toBe(404);
    expect((await call("/ajuda/compromisso?versao=constructor", "GET")).status).toBe(404);
    const current = await call("/ajuda/compromisso?versao=pt-1", "GET");
    const text = await current.text();
    expect(text).toContain("Se for contactado diretamente");
    expect(text).toContain("Quando a lei o exigir,");
  });

  it("accounts taking the same handle at once: one gets it, the others are told it is taken", async () => {
    const members = await Promise.all(Array.from({ length: 6 }, () => registerMember(harness)));
    const profile = {
      handle: `race-${crypto.randomUUID().slice(0, 8)}`,
      displayName: "Autora Exemplo",
      bio: "",
      website: "",
      contact: "author@example.test",
      contactRelay: false,
    };
    const answers = await Promise.all(
      members.map(async (member) => {
        const response = await call("/api/account/profile", "PUT", cookie(member), profile);
        return response.status === 200 ? "ok" : ((await response.json()) as { error: string }).error;
      }),
    );
    expect(answers.sort()).toEqual(["ok", ...Array(5).fill("slug-taken")]);
  });

  it("requires a profile contact and discloses it only through the contact action", async () => {
    const member = await registerMember(harness),
      session = cookie(member);
    const profile = {
      handle: `contact-${crypto.randomUUID().slice(0, 8)}`,
      displayName: "Autora Exemplo",
      bio: "",
      website: "",
      contactRelay: false,
    };
    expect((await call("/api/account/profile", "PUT", session, profile)).status).toBe(400);
    expect((await call("/api/account/profile", "PUT", session, { ...profile, contact: "not-a-contact" })).status).toBe(
      400,
    );
    expect(
      (await call("/api/account/profile", "PUT", session, { ...profile, contact: "author@example.test" })).status,
    ).toBe(200);
    const page = await call(`/u/${profile.handle}`, "GET");
    expect(await page.text()).not.toContain("author@example.test");
    const reveal = await call(`/u/${profile.handle}/contacto`, "POST");
    expect(reveal.status).toBe(200);
    expect(reveal.headers.get("x-robots-tag")).toContain("noindex");
    expect(await reveal.text()).toContain("mailto:author@example.test");
    const foreign = await app.request(`/u/${profile.handle}/contacto`, {
      method: "POST",
      headers: { origin: "https://elsewhere.test" },
    });
    expect(await foreign.text()).not.toContain("author@example.test");
  });

  it("refuses recovery-authority replacement and account deletion with a stale cookie", async () => {
    const member = await registerMember(harness);
    const before = (await harness.context.storage.getKeyring(member.accountId))!;
    const attacker = await recoveryAuthKeyPair(randomBytes(16));
    const replacement = await signedKeyringWrite(member, {
      revision: before.revision,
      recovery: { wrap: "AAAA", publicKey: toBase64Url(attacker.publicKey) },
    });
    expect((await call("/api/account/keyring", "PUT", cookie(member, 30), replacement)).status).toBe(403);
    expect((await call("/api/account", "DELETE", cookie(member, 30))).status).toBe(403);
    expect((await harness.context.storage.getKeyring(member.accountId))!.recovery.publicKey).toEqual(
      before.recovery.publicKey,
    );
    expect(
      (
        await call("/api/account/keyring", "PUT", cookie(member), {
          ...replacement,
          recovery: { publicKey: replacement.recovery!.publicKey },
        })
      ).status,
    ).toBe(400);
    expect((await call("/api/account/keyring", "PUT", cookie(member), replacement)).status).toBe(200);
    const nonceResponse = await call("/api/auth/recovery/nonce", "POST", undefined, {});
    const { nonce } = (await nonceResponse.json()) as { nonce: string };
    const { fromBase64Url } = await import("@petitions/crypto");
    const recovered = await call("/api/auth/recovery", "POST", undefined, {
      nonce,
      publicKey: replacement.recovery!.publicKey,
      signature: toBase64Url(await signRecoveryChallenge(attacker, fromBase64Url(nonce))),
    });
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("set-cookie")).toContain("s=");
  });

  it("a recovery session that rotates its code keeps the time it was verified, so it cannot keep itself fresh", async () => {
    const member = await registerMember(harness);
    const keyring = (await harness.context.storage.getKeyring(member.accountId))!;
    const session = cookie(member, 2, toBase64Url(keyring.recovery.publicKey));
    const verifiedAt = dependencies.sessions.decode(session.slice(2), harness.clock.now())!.userVerifiedAt;
    const next = await recoveryAuthKeyPair(randomBytes(16));
    const rotated = await call(
      "/api/account/keyring",
      "PUT",
      session,
      await signedKeyringWrite(member, {
        revision: keyring.revision,
        recovery: { wrap: "AAAA", publicKey: toBase64Url(next.publicKey) },
      }),
    );
    expect(rotated.status).toBe(200);
    const reissued = /(?:^|;\s*)s=([^;]+)/.exec(rotated.headers.get("set-cookie") ?? "")![1]!;
    const carried = dependencies.sessions.decode(reissued, harness.clock.now())!;
    expect(carried.verifiedWith).toEqual({ kind: "recovery", recoveryPublicKey: toBase64Url(next.publicKey) });
    expect(carried.userVerifiedAt).toEqual(verifiedAt);
  });

  it("a recovery sign-in uses up its challenge before checking the code, and refuses with one answer", async () => {
    const member = await registerMember(harness);
    const keyring = (await harness.context.storage.getKeyring(member.accountId))!;
    const holder = await recoveryAuthKeyPair(randomBytes(16));
    await harness.context.storage.updateKeyring(member.accountId, keyring.revision, {
      day: "2026-10-25",
      recovery: { wrap: keyring.recovery.wrap, publicKey: holder.publicKey },
    });
    const { fromBase64Url } = await import("@petitions/crypto");
    const nonce = async () =>
      ((await (await call("/api/auth/recovery/nonce", "POST", undefined, {})).json()) as { nonce: string }).nonce;
    const attempt = async (challenge: string, signedOver = challenge) => {
      const response = await call("/api/auth/recovery", "POST", undefined, {
        nonce: challenge,
        publicKey: toBase64Url(holder.publicKey),
        signature: toBase64Url(await signRecoveryChallenge(holder, fromBase64Url(signedOver))),
      });
      return { status: response.status, error: ((await response.json()) as { error?: string }).error };
    };
    // A wrong signature spends the challenge: the right one cannot then reuse it.
    const guessed = await nonce();
    expect(await attempt(guessed, await nonce())).toMatchObject({ error: "recovery-invalid" });
    expect(await attempt(guessed)).toMatchObject({ error: "recovery-invalid" });
    // A replay of a challenge that worked gets the same answer as a wrong code.
    const fresh = await nonce();
    expect((await attempt(fresh)).status).toBe(200);
    expect(await attempt(fresh)).toMatchObject({ error: "recovery-invalid" });
  });

  it("rejects cookies after passkey removal or recovery rotation", async () => {
    const member = await registerMember(harness);
    const passkeyCookie = cookie(member);
    const keyring = (await harness.context.storage.getKeyring(member.accountId))!;
    const recoveryCookie = cookie(member, 0, toBase64Url(keyring.recovery.publicKey));
    expect((await call("/api/account/keyring", "GET", recoveryCookie)).status).toBe(200);
    await harness.context.storage.updateKeyring(member.accountId, keyring.revision, {
      day: "2026-10-25",
      recovery: { wrap: keyring.recovery.wrap, publicKey: randomBytes(32) },
    });
    expect((await call("/api/account/keyring", "GET", recoveryCookie)).status).toBe(401);
    await harness.context.storage.deleteCredential(member.credentialId);
    expect((await call("/api/account/keyring", "GET", passkeyCookie)).status).toBe(401);
  });

  it("takes reports only with a member's proof, from this origin, within the address limit", async () => {
    // A plain POST does not file a report.
    const plain = await app.request("/denunciar", {
      method: "POST",
      headers: { origin: "https://peticoes.test", "content-type": "application/x-www-form-urlencoded" },
      body: "petition=x&reason=other&details=test",
    });
    expect(plain.status).not.toBe(200);
    const author = await registerMember(harness);
    const reporter = await registerMember(harness);
    await nextBatch(harness);
    await publish(harness, author, { slug: "auditada" });
    const body = await reportBody(harness, reporter, { petition: "auditada", details: "Texto." });
    const foreign = await app.request("/api/reports", {
      method: "POST",
      headers: { origin: "https://elsewhere.test", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(foreign.status).toBe(403);
    // A proof binds the text: changing it after proving is refused.
    expect((await call("/api/reports", "POST", undefined, { ...body, details: "Outro texto." })).status).toBe(400);
    expect((await call("/api/reports", "POST", undefined, body)).status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await call("/api/reports/challenge", "POST")).status);
    expect(statuses.at(-1)).toBe(429);
    const [row] = await harness.database.sql`select count(*)::int as count from reports`;
    expect(Number(row!["count"])).toBe(1);
  });

  async function emailRequest(email: string) {
    const epoch = (await currentEpoch(harness.context))!;
    const blinded = await blindTicket(await importTicketPublicKey(epoch.keys.ticket.publicKeySpki), randomBytes(32));
    return {
      epochId: epoch.epochId,
      blinded: blinded.blinded,
      email,
      morePrivate: false,
      pendingId: toBase64Url(randomBytes(16)),
    };
  }

  it("serializes the final email quota slot across concurrent issuances", async () => {
    const email = "quota@example.org";
    const key = await harness.context.secretBox.mac("email-rate", utf8(email));
    for (let i = 0; i < 9; i++) await harness.context.storage.spendBudget("email", key, "2026-10-25");
    const requests = await Promise.all([emailRequest(email), emailRequest(email)]);
    const results = await Promise.all(requests.map((request) => issueWithEmail(harness.context, request)));
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(await harness.context.storage.budgetSpent("email", key, "2026-10-25", "2026-10-19")).toBe(10);
  });

  it("rolls back quota and accepted-request cache if queue insertion fails", async () => {
    const request = await emailRequest("rollback@example.org");
    const storage: Storage = {
      ...harness.context.storage,
      transaction: (work) =>
        harness.context.storage.transaction((transaction) =>
          work({
            ...transaction,
            enqueueEmail: async () => {
              throw new Error("queue unavailable");
            },
          }),
        ),
    };
    await expect(issueWithEmail({ ...harness.context, storage }, request)).rejects.toThrow("queue unavailable");
    expect(await storage.getCachedIssuance(await sha256(request.blinded), harness.clock.now())).toBeUndefined();
    expect(
      await storage.budgetSpent(
        "email",
        await harness.context.secretBox.mac("email-rate", utf8(request.email)),
        "2026-10-25",
        "2026-10-19",
      ),
    ).toBe(0);
    expect((await issueWithEmail(harness.context, request)).ok).toBe(true);
  });
});
