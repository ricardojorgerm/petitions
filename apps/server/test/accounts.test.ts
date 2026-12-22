// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { generateKeyPairSync, sign } from "node:crypto";
import { concatBytes, fromBase64Url, randomBytes, sha256, toBase64Url, utf8, type CborValue } from "@petitions/crypto";
import { ASSERTION_FIELD_MAX, Busy, challengePurpose, consumeChallenge, err, withSettings } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  signedKeyringWrite,
  type Member,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { createAssertionVerifier } from "../src/security/webauthn.ts";
import { qrPng, qrSvg } from "../src/views/social-image.ts";
import { encodeCbor } from "@petitions/test-helpers/cbor";
import { testAssertion, testPasskey } from "@petitions/test-helpers/passkeys";

const ORIGIN = "https://peticoes.test";

describe("HTTP: one account, many passkeys; versioned keyring and vault writes", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let alice: Member;
  let secondPasskey: string;
  let recoveryPublicKey: string;

  beforeAll(async () => {
    harness = await createHarness();
    alice = await registerMember(harness);
    recoveryPublicKey = toBase64Url((await harness.context.storage.getKeyring(alice.accountId))!.recovery.publicKey);
    // Underscores matter: json keys must come back exactly as written (they were once camel-cased).
    secondPasskey = `a_${toBase64Url(randomBytes(12))}_9x`;
    await harness.context.storage.insertCredential({
      id: secondPasskey,
      accountId: alice.accountId,
      publicKey: randomBytes(77),
      counter: 0,
      transports: [],
      prfCapable: true,
      createdDay: "2026-10-25",
    });
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp(dependencies);
  });
  afterAll(() => harness.close());

  /** A session cookie verified with the passkey `credentialId`. */
  const cookie = (credentialId: string, minutesAgo = 0, accountId = alice.accountId) =>
    sessionCookie(dependencies, { accountId, credentialId }, { minutesAgo });
  /** A session cookie from alice's recovery code. */
  const recoveryCookie = () => sessionCookie(dependencies, alice, { recovery: recoveryPublicKey });
  const call = async (method: string, path: string, session: string | undefined, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(session ? { cookie: session } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const keyring = () => harness.context.storage.getKeyring(alice.accountId);

  it("can refuse an account request at the address limit while session storage is unavailable", async () => {
    const limited = createApp({
      ...dependencies,
      rateLimiter: { allow: () => err("rate-limited") },
      context: {
        ...dependencies.context,
        storage: {
          ...dependencies.context.storage,
          async getCredential() {
            throw new Busy();
          },
        },
      },
    });
    const response = await limited.request("/api/account", { headers: { cookie: cookie(alice.credentialId) } });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "rate-limited" });
  });

  it("never moves a passkey's counter back, whichever of two logins writes last", async () => {
    await harness.context.storage.acceptCredentialCounter(secondPasskey, 10, Uint8Array.of(10));
    await harness.context.storage.acceptCredentialCounter(secondPasskey, 5, Uint8Array.of(5));
    const kept = (await harness.context.storage.getCredential(secondPasskey))!;
    expect(kept.counter).toBe(10);
    // The assertion kept is the one the kept counter came from.
    expect(kept.counterAssertion).toEqual(Uint8Array.of(10));
  });

  it("signs in with an ML-DSA passkey of each size, and not with another key's signature", async () => {
    const relyingParty = { name: "Test", id: "peticoes.test", origin: ORIGIN };
    const verifier = createAssertionVerifier(harness.context.storage, relyingParty);
    for (const algorithm of ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"] as const) {
      const passkey = await testPasskey(algorithm);
      const id = toBase64Url(randomBytes(16));
      await harness.context.storage.insertCredential({
        id,
        accountId: (await registerMember(harness)).accountId,
        publicKey: passkey.coseKey,
        counter: 0,
        transports: [],
        prfCapable: false,
        createdDay: "2026-10-25",
      });
      for (const [signer, ok] of [
        [await testPasskey(algorithm), false],
        [passkey, true],
      ] as const) {
        const challenge = randomBytes(32);
        const response = await testAssertion(signer, challenge, ORIGIN);
        const answer = { id, rawId: id, type: "public-key", clientExtensionResults: {}, response };
        expect((await verifier.verifyAssertion(answer, challenge)).ok).toBe(ok);
      }
    }
  });

  it("accepts the same assertion again from a passkey that counts, and refuses a copy or a counter that went back", async () => {
    // A software authenticator with a signature counter, as hardware security keys have.
    const pair = generateKeyPairSync("ed25519");
    const publicKey = new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" })).slice(-32);
    const id = toBase64Url(randomBytes(16));
    await harness.context.storage.insertCredential({
      id,
      accountId: (await registerMember(harness)).accountId,
      publicKey: encodeCbor(
        new Map<number, CborValue>([
          [1, 1],
          [3, -8],
          [-1, 6],
          [-2, publicKey],
        ]),
      ),
      counter: 0,
      transports: [],
      prfCapable: false,
      createdDay: "2026-10-25",
    });
    const relyingParty = { name: "Test", id: "peticoes.test", origin: ORIGIN };
    const assert = async (challenge: Uint8Array, counter: number, padding = "") => {
      const count = new Uint8Array(4);
      new DataView(count.buffer).setUint32(0, counter);
      const authenticatorData = concatBytes(await sha256(utf8(relyingParty.id)), Uint8Array.of(0x05), count);
      const clientDataJSON = utf8(
        JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(challenge), origin: ORIGIN, padding }),
      );
      const signature = sign(null, concatBytes(authenticatorData, await sha256(clientDataJSON)), pair.privateKey);
      return {
        id,
        rawId: id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          authenticatorData: toBase64Url(authenticatorData),
          clientDataJSON: toBase64Url(clientDataJSON),
          signature: toBase64Url(signature),
        },
      };
    };
    const verifier = createAssertionVerifier(harness.context.storage, relyingParty);
    const stored = async () => (await harness.context.storage.getCredential(id))!.counter;
    const challenge = randomBytes(32);
    const first = await assert(challenge, 7);
    expect((await verifier.verifyAssertion(first, challenge)).ok).toBe(true);
    expect(await stored()).toBe(7);
    // The exact retry of an action carries this same assertion; the action's own challenge decides what it gets.
    expect((await verifier.verifyAssertion(first, challenge)).ok).toBe(true);
    expect(await stored()).toBe(7);
    // Anything else signed at that same count is a copy of the passkey keeping step with the original.
    const copied = randomBytes(32);
    expect((await verifier.verifyAssertion(await assert(copied, 7), copied)).ok).toBe(false);
    expect((await verifier.verifyAssertion(first, challenge)).ok).toBe(true);
    const next = randomBytes(32);
    expect((await verifier.verifyAssertion(await assert(next, 6), next)).ok).toBe(false);
    expect((await verifier.verifyAssertion(await assert(next, 8), next)).ok).toBe(true);
    expect(await stored()).toBe(8);
    // The assertion is kept as evidence and logged: client data padded past the limit is refused, signed or not.
    const padded = randomBytes(32);
    const limit = Math.floor((ASSERTION_FIELD_MAX * 3) / 4);
    expect((await verifier.verifyAssertion(await assert(padded, 9, "x".repeat(limit)), padded)).ok).toBe(false);
    expect((await verifier.verifyAssertion(await assert(padded, 9, "x".repeat(limit - 300)), padded)).ok).toBe(true);

    // Two assertions read the stored counter at once and the higher one writes first: the lower one is judged
    // against what was written, not against its own older read.
    const snapshot = (await harness.context.storage.getCredential(id))!;
    const ahead = randomBytes(32);
    expect((await verifier.verifyAssertion(await assert(ahead, 10), ahead)).ok).toBe(true);
    const read = harness.context.storage.getCredential;
    let reads = 0;
    harness.context.storage.getCredential = async (credentialId) => (reads++ === 0 ? snapshot : read(credentialId));
    try {
      const behind = randomBytes(32);
      expect((await verifier.verifyAssertion(await assert(behind, 9), behind)).ok).toBe(false);
    } finally {
      harness.context.storage.getCredential = read;
    }
    expect(await stored()).toBe(10);
    // A database failure while judging the counter is a server error, not an invalid assertion.
    const accept = harness.context.storage.acceptCredentialCounter;
    harness.context.storage.acceptCredentialCounter = async () => {
      throw new Error("database down");
    };
    try {
      const unlucky = randomBytes(32);
      await expect(verifier.verifyAssertion(await assert(unlucky, 11), unlucky)).rejects.toThrow("database down");
    } finally {
      harness.context.storage.acceptCredentialCounter = accept;
    }
  });

  it("refuses a login over a used challenge before verifying its assertion", async () => {
    const { nonce } = (await call("POST", "/api/auth/nonce", undefined, { purpose: "login" })).body as {
      nonce: string;
    };
    expect(await consumeChallenge(dependencies.context, fromBase64Url(nonce), challengePurpose.login)).toBe(true);
    const original = dependencies.context.assertions;
    let verified = 0;
    dependencies.context.assertions = {
      async verifyAssertion() {
        verified++;
        return { ok: false, error: "assertion-invalid" };
      },
    };
    try {
      const answer = await call("POST", "/api/auth/login", undefined, { nonce, response: {} });
      expect(answer.body).toMatchObject({ error: "challenge-invalid" });
      expect(verified).toBe(0);
    } finally {
      dependencies.context.assertions = original;
    }
  });

  it("public group and log reads give the published slot length, not the one a new epoch brought", async () => {
    const writer = dependencies.context;
    const published = writer.settings().slotMinutes + 5;
    dependencies.publicContext = {
      ...writer,
      settings: () => withSettings(writer.settings(), { slotMinutes: published }),
    };
    try {
      const group = await app.request("/api/groups/members");
      expect(((await group.json()) as { slotMinutes: number }).slotMinutes).toBe(published);
    } finally {
      delete dependencies.publicContext;
    }
  });

  it("tells the browser when a session it starts ends, the same moment as its cookie", async () => {
    const { nonce } = (await call("POST", "/api/auth/nonce", undefined, { purpose: "login" })).body as {
      nonce: string;
    };
    const original = dependencies.context.assertions;
    dependencies.context.assertions = {
      async verifyAssertion() {
        return {
          ok: true,
          value: {
            accountId: alice.accountId,
            credentialId: alice.credentialId,
            credentialPublicKey: new Uint8Array(),
            evidence: { authenticatorData: "", clientDataJSON: "", signature: "", credentialId: alice.credentialId },
          },
        };
      },
    };
    try {
      const response = await app.request("/api/auth/login", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ nonce, response: {} }),
      });
      expect(response.status).toBe(200);
      const { sessionExpiresAt } = (await response.json()) as { sessionExpiresAt: string };
      const value = /(?:^|[;,] ?)s=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")![1]!;
      const session = dependencies.sessions.decode(value, harness.clock.now())!;
      expect(sessionExpiresAt).toBe(session.expiresAt.toISOString());
      // Expiries are rounded up to a coarse boundary, so the session lasts its hours and a little more.
      const hours = (session.expiresAt.getTime() - harness.clock.now().getTime()) / 3_600_000;
      expect(hours).toBeGreaterThanOrEqual(dependencies.config.windows.sessionHours);
      expect(hours).toBeLessThan(dependencies.config.windows.sessionHours + 1);
    } finally {
      dependencies.context.assertions = original;
    }
  });

  it("prevents caches from storing signed-in account responses", async () => {
    for (const path of ["/api/account", "/api/account/keyring", "/api/account/blobs/vault"]) {
      const response = await app.request(path, { headers: { cookie: cookie(alice.credentialId) } });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("'new' ignores the session and uses a fresh user handle; 'add' uses the account's own", async () => {
    const account = (await harness.context.storage.getAccount(alice.accountId))!;
    const fresh = cookie(alice.credentialId);
    const created = await call("POST", "/api/auth/register/options", fresh, { intent: "new" });
    expect(created.status).toBe(200);
    const newOptions = created.body["options"] as { user: { id: string }; excludeCredentials: unknown[] };
    expect(newOptions.user.id).not.toBe(toBase64Url(account.userHandle));
    expect(newOptions.excludeCredentials).toEqual([]);

    const added = await call("POST", "/api/auth/register/options", fresh, { intent: "add" });
    expect(added.status).toBe(200);
    const addOptions = added.body["options"] as { user: { id: string }; excludeCredentials: { id: string }[] };
    expect(addOptions.user.id).toBe(toBase64Url(account.userHandle));
    expect(addOptions.excludeCredentials.map((credential) => credential.id).sort()).toEqual(
      [alice.credentialId, secondPasskey].sort(),
    );
  });

  it("adding a passkey needs a fresh verification; a session cookie alone is not enough", async () => {
    expect((await call("POST", "/api/auth/register/options", undefined, { intent: "add" })).status).toBe(401);
    const stale = await call("POST", "/api/auth/register/options", cookie(alice.credentialId, 30), { intent: "add" });
    expect(stale).toMatchObject({ status: 403, body: { error: "session-stale" } });
    const completion = await call("POST", "/api/auth/register", cookie(alice.credentialId, 30), {
      intent: "add",
      nonce: toBase64Url(randomBytes(32)),
      response: {},
      prfEnabled: true,
    });
    expect(completion).toMatchObject({ status: 403, body: { error: "session-stale" } });
  });

  it("requires self-signed write authority for a new keyring", async () => {
    const member = await registerMember(harness);
    await harness.database.sql`delete from keyrings where account_id=${member.accountId}`;
    const create = {
      revision: 0,
      encryptedKeyring: toBase64Url(randomBytes(64)),
      passkeyWraps: {},
      recovery: { wrap: toBase64Url(randomBytes(40)), publicKey: toBase64Url(randomBytes(32)) },
    };
    const session = cookie(member.credentialId, 0, member.accountId);
    // Signed, but not by the key it states.
    const { writeSignature } = await signedKeyringWrite(member, {
      revision: 0,
      encryptedKeyring: create.encryptedKeyring,
    });
    const response = await call("PUT", "/api/account/keyring", session, {
      ...create,
      writePublicKey: toBase64Url(randomBytes(32)),
      writeSignature,
    });
    expect(response).toMatchObject({ status: 403, body: { error: "keyring-unsigned" } });
    expect(await harness.context.storage.getKeyring(member.accountId)).toBeUndefined();
  });
  it("the keyring is created once; updates are conditional on the revision", async () => {
    const session = cookie(alice.credentialId);
    const before = (await keyring())!;
    const again = await call("PUT", "/api/account/keyring", session, {
      revision: 0,
      encryptedKeyring: toBase64Url(randomBytes(64)),
      passkeyWraps: {},
      recovery: { wrap: toBase64Url(randomBytes(40)), publicKey: toBase64Url(randomBytes(32)) },
      writePublicKey: toBase64Url(randomBytes(32)),
      writeSignature: toBase64Url(randomBytes(64)),
      commitment: "123",
    });
    expect(again).toMatchObject({ status: 409, body: { error: "keyring-exists" } });
    expect((await keyring())!.encryptedKeyring).toEqual(before.encryptedKeyring);

    const replacement = toBase64Url(randomBytes(64));
    const stale = await call(
      "PUT",
      "/api/account/keyring",
      session,
      await signedKeyringWrite(alice, { revision: before.revision + 5, encryptedKeyring: replacement }),
    );
    expect(stale).toMatchObject({ status: 409, body: { error: "keyring-conflict" } });
    const written = await call(
      "PUT",
      "/api/account/keyring",
      session,
      await signedKeyringWrite(alice, { revision: before.revision, encryptedKeyring: replacement }),
    );
    expect(written).toEqual({ status: 200, body: { revision: before.revision + 1 } });
    const read = await call("GET", "/api/account/keyring", session);
    expect(read.body).toMatchObject({ encryptedKeyring: replacement, revision: before.revision + 1 });
  });

  it("of two writers on one revision exactly one wins", async () => {
    const session = cookie(alice.credentialId);
    const { revision } = (await keyring())!;
    const results = await Promise.all(
      [1, 2, 3].map(async () =>
        call(
          "PUT",
          "/api/account/keyring",
          session,
          await signedKeyringWrite(alice, { revision, encryptedKeyring: toBase64Url(randomBytes(64)) }),
        ),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([200, 409, 409]);
  });

  it("a passkey wrap must name a current passkey of the account, even one named like the recovery wrap", async () => {
    const session = cookie(alice.credentialId);
    const { revision, recovery } = (await keyring())!;
    const wrapWrite = async (passkeyWraps: Record<string, string>) =>
      call("PUT", "/api/account/keyring", session, await signedKeyringWrite(alice, { revision, passkeyWraps }));
    // "recovery" is no passkey of the account, like any other unknown credential id.
    expect(await wrapWrite({ recovery: "wrap" })).toMatchObject({ status: 400, body: { error: "keyring-invalid" } });
    expect((await wrapWrite({ [secondPasskey]: "wrp2" })).status).toBe(200);
    const after = (await keyring())!;
    expect(after.passkeyWraps[secondPasskey]).toBe("wrp2");
    expect(after.recovery.wrap).toBe(recovery.wrap);
  });

  it("removal needs a fresh verification with another passkey; the wrap goes with it and stays gone", async () => {
    const path = `/api/account/credentials/${encodeURIComponent(secondPasskey)}`;
    expect((await call("DELETE", path, cookie(alice.credentialId, 30))).body["error"]).toBe("session-stale");
    expect((await call("DELETE", path, cookie(secondPasskey))).body["error"]).toBe("credential-in-use");
    expect((await call("DELETE", path, undefined)).body["error"]).toBe("session-needed");
    expect((await call("DELETE", "/api/account/credentials/not-held", cookie(alice.credentialId))).status).toBe(404);
    const { revision } = (await keyring())!;
    expect(await call("DELETE", path, cookie(alice.credentialId))).toEqual({ status: 200, body: { ok: true } });
    const after = (await keyring())!;
    expect(after.passkeyWraps[secondPasskey]).toBeUndefined();
    expect(after.revision).toBe(revision + 1);
    // A device that read before the removal cannot write; one that reads again cannot bring the wrap back.
    const stale = await call(
      "PUT",
      "/api/account/keyring",
      cookie(alice.credentialId),
      await signedKeyringWrite(alice, { revision, passkeyWraps: { [secondPasskey]: "wrp2" } }),
    );
    expect(stale.body["error"]).toBe("keyring-conflict");
    const resurrect = await call(
      "PUT",
      "/api/account/keyring",
      cookie(alice.credentialId),
      await signedKeyringWrite(alice, { revision: after.revision, passkeyWraps: { [secondPasskey]: "wrp2" } }),
    );
    expect(resurrect.body["error"]).toBe("keyring-invalid");
  });

  it("the last passkey is never removed, even with the recovery code", async () => {
    const path = `/api/account/credentials/${encodeURIComponent(alice.credentialId)}`;
    expect(await call("DELETE", path, recoveryCookie())).toMatchObject({
      status: 409,
      body: { error: "credential-last" },
    });
    expect(await harness.context.storage.getCredential(alice.credentialId)).toBeDefined();
  });

  it("vault blobs are conditional (create only, then by revision); drafts may overwrite", async () => {
    const session = cookie(alice.credentialId);
    const path = "/api/account/blobs/vault/receipts";
    const data = () => toBase64Url(randomBytes(48));
    expect((await call("PUT", path, session, { data: data() })).body["error"]).toBe("blob-invalid");
    const created = await call("PUT", path, session, { data: data(), revision: null });
    expect(created.status).toBe(200);
    const first = created.body["revision"] as number;
    expect((await call("PUT", path, session, { data: data(), revision: null })).body["error"]).toBe("blob-conflict");
    const second = (await call("PUT", path, session, { data: data(), revision: first })).body["revision"] as number;
    expect(second).toBeGreaterThan(first);
    expect((await call("PUT", path, session, { data: data(), revision: first })).body["error"]).toBe("blob-conflict");
    expect((await call("GET", path, session)).body["revision"]).toBe(second);
    // Deleted and made again, the blob repeats no revision it had: a writer that read it before is refused.
    expect((await call("DELETE", path, session)).status).toBe(200);
    const remade = (await call("PUT", path, session, { data: data(), revision: null })).body["revision"] as number;
    expect([first, second]).not.toContain(remade);
    for (const stale of [first, second])
      expect((await call("PUT", path, session, { data: data(), revision: stale })).body["error"]).toBe("blob-conflict");
    const draft = "/api/account/blobs/draft/one";
    const draftFirst = (await call("PUT", draft, session, { data: data() })).body["revision"] as number;
    expect((await call("PUT", draft, session, { data: data() })).body["revision"]).toBeGreaterThan(draftFirst);
  });

  it("deleting the account removes passkeys, keyring and vault", async () => {
    const bob = await registerMember(harness);
    const session = cookie(bob.credentialId, 0, bob.accountId);
    await call("PUT", "/api/account/blobs/vault/details", session, {
      data: toBase64Url(randomBytes(48)),
      revision: null,
    });
    expect(await call("DELETE", "/api/account", session)).toEqual({ status: 200, body: { ok: true } });
    expect(await harness.context.storage.getAccount(bob.accountId)).toBeUndefined();
    expect(await harness.context.storage.getCredential(bob.credentialId)).toBeUndefined();
    expect(await harness.context.storage.getKeyring(bob.accountId)).toBeUndefined();
    expect(await harness.context.storage.getBlob("vault", bob.accountId, "details")).toBeUndefined();
    // No group entry names an account, so deleting one cannot touch the group: the entry stays until the
    // next renewal.
    const [entry] = await harness.database.sql`select batch_no from identity_commitments
      where commitment = ${bob.commitment}`;
    expect(entry).toBeDefined();
  });
});

describe("HTTP: abuse controls cover every route", () => {
  it("rate-limits the images rendered on request, which sit outside the API", async () => {
    const harness = await createHarness({ rateLimits: { requestsPerIpPerMinute: 2 } });
    try {
      const author = await registerMember(harness);
      await publish(harness, author, { slug: "image-limits" });
      const dependencies = await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: harness.context.storage,
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        clock: harness.clock,
      });
      const app = createApp(dependencies);
      const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
      const statuses: number[] = [];
      // Each request names another address, as someone working around a cache would.
      for (let index = 0; index < 10; index++)
        statuses.push((await app.request(`/image-limits/partilhar/qr.png?v=${index}`)).status);
      expect(statuses.slice(0, 8)).toEqual(Array(8).fill(200));
      expect(statuses.slice(8)).toEqual([429, 429]);
      // The vector code is drawn on request too, and counts in the same limit.
      expect((await app.request("/image-limits/partilhar/qr.svg")).status).toBe(429);
      expect((await app.request("/image-limits/partilhar/qr.svg", {}, from("198.51.100.8"))).status).toBe(200);
      // The same code asked for at once is one drawing, the very PNG the rasterizer draws in one go.
      const svg = qrSvg("https://peticoes.test/image-limits");
      const [png, again] = await Promise.all([qrPng(svg), qrPng(svg)]);
      expect(again).toBe(png);
    } finally {
      await harness.close();
    }
  });

  it("rate-limits page requests per address, leaving other addresses, static files and probes alone", async () => {
    const harness = await createHarness({ rateLimits: { requestsPerIpPerMinute: 2 } });
    try {
      const dependencies = await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: harness.context.storage,
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        clock: harness.clock,
      });
      const app = createApp(dependencies);
      const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
      const statuses: number[] = [];
      // Each request asks for another listing, as someone working around a cache would.
      for (let index = 1; index <= 21; index++)
        statuses.push((await app.request(`/?pagina=${index}`, {}, from("198.51.100.7"))).status);
      expect(statuses.slice(0, 20)).toEqual(Array(20).fill(200));
      expect(statuses[20]).toBe(429);
      expect((await app.request("/termos", {}, from("198.51.100.7"))).status).toBe(429);
      expect((await app.request("/", {}, from("198.51.100.8"))).status).toBe(200);
      for (const path of ["/healthz", "/static/style.css"])
        expect((await app.request(path, {}, from("198.51.100.7"))).status).not.toBe(429);
    } finally {
      await harness.close();
    }
  });

  it("sign-in and registration endpoints are rate limited", async () => {
    const harness = await createHarness({ rateLimits: { requestsPerIpPerMinute: 2 } });
    try {
      const dependencies = await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: harness.context.storage,
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        clock: harness.clock,
      });
      const app = createApp(dependencies);
      for (const [path, body] of [
        ["/api/auth/nonce", { purpose: "login" }],
        ["/api/auth/register/options", { intent: "new" }],
        ["/api/auth/recovery/nonce", {}],
      ] as const) {
        const statuses: number[] = [];
        for (let index = 0; index < 5; index++) {
          const response = await app.request(path, {
            method: "POST",
            headers: { origin: ORIGIN, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          statuses.push(response.status);
        }
        expect(statuses.slice(-1)).toEqual([429]);
      }
    } finally {
      await harness.close();
    }
  });
});
