// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { generateKeyPairSync, randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { createTestDatabase, type TestDatabase } from "@petitions/adapter-postgres/testing";
import { portugal } from "@petitions/region-pt";
import {
  concatBytes,
  deriveAccountId,
  keyringWriteKeyPair,
  randomBytes,
  sha256,
  signKeyringWrite,
  toBase64Url,
  utf8,
  type CborValue,
} from "@petitions/crypto";
import {
  challengePurpose,
  ensureTicketEpochs,
  issueChallenge,
  issueWithEmail,
  issueWithdrawalEmail,
  alertWhenRelayDown,
  sendDueEmails,
  today,
  MailRejected,
  MAX_BLOBS_PER_ACCOUNT,
  MAX_CREDENTIALS_PER_ACCOUNT,
} from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  registerMember,
  signedKeyringWrite,
  type Member,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { readBrandFiles } from "../src/brand-files.ts";
import { exportInstance, importArchive } from "../src/archive/instance-archive.ts";
import { encodeCbor } from "@petitions/test-helpers/cbor";
import { testPasskey } from "@petitions/test-helpers/passkeys";

const ORIGIN = "https://peticoes.test";

/** A fresh Ed25519 public key, as a software passkey would hold. */
function ed25519PublicKey(): Uint8Array {
  const pair = generateKeyPairSync("ed25519");
  return new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" })).slice(-32);
}

/** A software passkey's registration with "none" attestation and an Ed25519 key (alg -8), or the COSE key given. */
async function softRegistration(
  nonce: string,
  publicKey: Uint8Array | Map<number, CborValue>,
  transports?: unknown,
  idBytes = 16,
  credentialId = randomBytes(idBytes),
) {
  const cose = encodeCbor(
    publicKey instanceof Map
      ? publicKey
      : new Map<number, CborValue>([
          [1, 1],
          [3, -8],
          [-1, 6],
          [-2, publicKey],
        ]),
  );
  const authData = concatBytes(
    await sha256(utf8("peticoes.test")),
    Uint8Array.of(0x45), // user present, user verified, attested credential data
    new Uint8Array(4),
    new Uint8Array(16),
    Uint8Array.of(credentialId.length >> 8, credentialId.length & 255),
    credentialId,
    cose,
  );
  const attestationObject = encodeCbor(
    new Map<string, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  const clientDataJSON = utf8(JSON.stringify({ type: "webauthn.create", challenge: nonce, origin: ORIGIN }));
  return {
    cose,
    response: {
      id: toBase64Url(credentialId),
      rawId: toBase64Url(credentialId),
      type: "public-key",
      response: {
        clientDataJSON: toBase64Url(clientDataJSON),
        attestationObject: toBase64Url(attestationObject),
        transports,
      },
      clientExtensionResults: {},
    },
  };
}

describe("account security boundaries", () => {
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

  const cookie = (member: Pick<Member, "accountId" | "credentialId">, minutesAgo = 0) =>
    sessionCookie(dependencies, member, { minutesAgo });
  /** A limit's refusal as the site words it, which names the limit. */
  const said = (key: string, limit: number) => {
    const message = dependencies.translator("pt-PT").t(key, { limit });
    expect(message).toContain(String(limit));
    return message;
  };
  const call = (method: string, path: string, session?: string, body?: unknown, target = app) =>
    target.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(session ? { cookie: session } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const register = async (
    publicKey: Uint8Array | Map<number, CborValue>,
    target = app,
    transports?: unknown,
    idBytes?: number,
    credentialId?: Uint8Array,
  ) => {
    const options = (await (
      await call("POST", "/api/auth/register/options", undefined, { intent: "new" }, target)
    ).json()) as {
      nonce: string;
    };
    const soft = await softRegistration(options.nonce, publicKey, transports, idBytes, credentialId);
    const response = await call(
      "POST",
      "/api/auth/register",
      undefined,
      { intent: "new", nonce: options.nonce, response: soft.response, prfEnabled: true },
      target,
    );
    return { response, accountId: await deriveAccountId(soft.cose), credentialId: soft.response.id };
  };

  it("refuses address spellings that the mailer would deliver to a mailbox under another quota", async () => {
    const request = (email: string) =>
      issueWithEmail(harness.context, {
        epochId: "none",
        blinded: randomBytes(256),
        email,
        morePrivate: false,
        pendingId: "p".repeat(16),
      });
    for (const email of [
      "a<victim@example.com>",
      "zz<victim@example.com>",
      "x;victim@example.com",
      "group:victim@example.com;",
      "victim@example.com.",
      "a,b@example.com",
      '"q"@example.com',
    ])
      expect(await request(email), email).toEqual({ ok: false, error: "email-invalid" });
    for (const email of ["Eva@Example.org", "joão.silva+x@correio.pt", "x@sub.domínio.pt"])
      expect(await request(email), email).not.toEqual({ ok: false, error: "email-invalid" });
  });

  it("refuses Unicode domains that match the address pattern but cannot be parsed", async () => {
    const email = "x@\u0660.example";
    const pendingId = "p".repeat(16);
    const request = { email, pendingId, morePrivate: false };
    expect(await issueWithEmail(harness.context, { ...request, epochId: "none", blinded: randomBytes(256) })).toEqual({
      ok: false,
      error: "email-invalid",
    });
    expect(await issueWithdrawalEmail(harness.context, request)).toEqual({ ok: false, error: "email-invalid" });
  });

  it("accepts keyring writes only when signed with the account's write key", async () => {
    const member = await registerMember(harness);
    const stale = cookie(member, 600);
    const revision = async () => (await harness.context.storage.getKeyring(member.accountId))!.revision;
    const put = async (body: unknown) => {
      const response = await call("PUT", "/api/account/keyring", stale, body);
      return { status: response.status, error: ((await response.json()) as { error?: string }).error };
    };

    // A cookie alone changes nothing: every write carries its signature.
    const garbage = toBase64Url(randomBytes(64));
    expect(await put({ revision: await revision(), encryptedKeyring: garbage })).toEqual({
      status: 400,
      error: "keyring-invalid",
    });
    expect(await put({ revision: await revision(), passkeyWraps: { [member.credentialId]: garbage } })).toEqual({
      status: 400,
      error: "keyring-invalid",
    });

    // A signature over other contents does not carry over.
    const forged = await signedKeyringWrite(member, {
      revision: await revision(),
      encryptedKeyring: toBase64Url(randomBytes(64)),
    });
    expect(await put({ ...forged, encryptedKeyring: garbage })).toEqual({ status: 403, error: "keyring-unsigned" });

    // Nor does another key's, even one the write names: the key is the one the keyring was made with.
    const other = { ...member, accountMasterKey: randomBytes(32) };
    const otherKey = toBase64Url((await keyringWriteKeyPair(other.accountMasterKey, member.accountId)).publicKey);
    const takeover = await signedKeyringWrite(other, {
      revision: await revision(),
      encryptedKeyring: garbage,
      writePublicKey: otherKey,
    });
    expect(await put(takeover)).toEqual({ status: 403, error: "keyring-unsigned" });

    const before = (await harness.context.storage.getKeyring(member.accountId))!.encryptedKeyring;
    const genuine = await signedKeyringWrite(member, { revision: await revision(), encryptedKeyring: garbage });
    expect((await put(genuine)).status).toBe(200);
    expect((await harness.context.storage.getKeyring(member.accountId))!.encryptedKeyring).not.toEqual(before);
  });

  it("takes a keyring write's authority only from the revision it replaces", async () => {
    const member = await registerMember(harness);
    const { storage } = harness.context;
    const session = cookie(member, 600);
    // The holder of the current key reads the keyring; a new key (an administrator's new keyring) then commits.
    const snapshot = (await storage.getKeyring(member.accountId))!;
    const replacement = await keyringWriteKeyPair(randomBytes(32), member.accountId);
    const replaced = await storage.updateKeyring(member.accountId, snapshot.revision, {
      day: today(harness.context),
      writePublicKey: replacement.publicKey,
    });
    expect(replaced.ok).toBe(true);
    const read = storage.getKeyring;
    storage.getKeyring = async () => snapshot;
    try {
      const stale = await call(
        "PUT",
        "/api/account/keyring",
        session,
        await signedKeyringWrite(member, {
          revision: snapshot.revision + 1,
          encryptedKeyring: toBase64Url(randomBytes(64)),
        }),
      );
      expect(stale.status).toBe(409);
    } finally {
      storage.getKeyring = read;
    }
    expect((await storage.getKeyring(member.accountId))!.writePublicKey).toEqual(replacement.publicKey);
  });

  it("answers a base64url field that encodes no bytes as invalid", async () => {
    const member = await registerMember(harness);
    const response = await call("PUT", "/api/account/keyring", cookie(member, 600), {
      revision: 1,
      encryptedKeyring: "AAAAA",
      writeSignature: "AAAAA",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("keyring-invalid");
    // Nor a second spelling of bytes, which the archive would not read back, even under a genuine signature.
    const spelled = await call(
      "PUT",
      "/api/account/keyring",
      cookie(member, 600),
      await signedKeyringWrite(member, { revision: 1, encryptedKeyring: "_x" }),
    );
    expect(spelled.status).toBe(400);
  });

  it("drops a queued email it can never read without holding back the batch", async () => {
    const now = harness.clock.now();
    await harness.context.storage.enqueueEmail({
      id: crypto.randomUUID(),
      sendAfter: new Date(now.getTime() - 60_000),
      expiresAt: new Date(now.getTime() + 3_600_000),
      sealedMessage: randomBytes(80),
    });
    const mailer = createCaptureMailer();
    expect(await sendDueEmails(harness.context, mailer)).toBe(0);
    expect((await harness.database.sql`select from email_queue`).length).toBe(0);
  });

  it("stops a batch when the relay keeps failing, and sends it all once the relay answers", async () => {
    const now = harness.clock.now();
    const message = { to: "someone@example.org", subject: "s", text: "t" };
    for (let index = 0; index < 5; index++)
      await harness.context.storage.enqueueEmail({
        id: crypto.randomUUID(),
        sendAfter: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 3 * 3_600_000),
        sealedMessage: await harness.context.secretBox.seal(utf8(JSON.stringify(message)), "email-queue"),
      });
    let attempts = 0;
    const lines: string[] = [];
    const down = alertWhenRelayDown(
      {
        send: async () => {
          attempts++;
          throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:25"), { code: "ECONNREFUSED" });
        },
      },
      (line) => lines.push(line),
    );
    expect(await sendDueEmails(harness.context, down)).toBe(0);
    expect(attempts).toBe(3);
    // A batch's rows are held until a sending moment five minutes on at least; the operator is told once, by the error's code alone, however
    // long the relay stays down.
    harness.clock.advanceMinutes(20);
    expect(await sendDueEmails(harness.context, down)).toBe(0);
    expect(lines).toEqual(["mail-relay-down error=ECONNREFUSED"]);
    // One message failing is not the relay: the rest of the batch still goes.
    attempts = 0;
    const flaky = {
      send: async () => {
        if (attempts++ === 1) throw new Error("refused");
      },
    };
    harness.clock.advanceMinutes(20);
    expect(await sendDueEmails(harness.context, flaky)).toBe(4);
    // The one that failed waits until its batch's hold ends.
    expect(await sendDueEmails(harness.context, createCaptureMailer())).toBe(0);
    harness.clock.advanceMinutes(20);
    expect(await sendDueEmails(harness.context, createCaptureMailer())).toBe(1);
    // A recipient refused for good says the relay is up: the batch goes on however many there are, and
    // those rows are not kept to be refused again on every tick.
    for (let index = 0; index < 6; index++)
      await harness.context.storage.enqueueEmail({
        id: crypto.randomUUID(),
        sendAfter: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 3 * 3_600_000),
        sealedMessage: await harness.context.secretBox.seal(utf8(JSON.stringify(message)), "email-queue"),
      });
    attempts = 0;
    const refusing = {
      send: async () => {
        if (attempts++ < 5) throw new MailRejected("no such mailbox");
      },
    };
    expect(await sendDueEmails(harness.context, refusing)).toBe(1);
    expect(attempts).toBe(6);
    harness.clock.advanceMinutes(20);
    expect(await sendDueEmails(harness.context, createCaptureMailer())).toBe(0);
    harness.clock.current = now;
  });

  it("sends nothing after its expiry, even when the batch was fetched before it", async () => {
    const now = harness.clock.now();
    const message = { to: "someone@example.org", subject: "s", text: "t" };
    for (let index = 0; index < 2; index++)
      await harness.context.storage.enqueueEmail({
        id: crypto.randomUUID(),
        sendAfter: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 1000),
        sealedMessage: await harness.context.secretBox.seal(utf8(JSON.stringify(message)), "email-queue"),
      });
    // The first send starts a second before the expiry and ends a second after it.
    const slow = { send: async () => void (harness.clock.current = new Date(now.getTime() + 2000)) };
    expect(await sendDueEmails(harness.context, slow)).toBe(1);
    expect((await harness.database.sql`select from email_queue`).length).toBe(0);
    harness.clock.current = now;
  });

  it("two servers sending at once send each message once", async () => {
    const now = harness.clock.now();
    for (let index = 0; index < 6; index++) {
      const message = { to: `person${index}@example.org`, subject: "s", text: "t" };
      await harness.context.storage.enqueueEmail({
        id: crypto.randomUUID(),
        sendAfter: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 3_600_000),
        sealedMessage: await harness.context.secretBox.seal(utf8(JSON.stringify(message)), "email-queue"),
      });
    }
    const sent: string[] = [];
    const relay = {
      send: async (message: { to: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        sent.push(message.to);
      },
    };
    await Promise.all([sendDueEmails(harness.context, relay), sendDueEmails(harness.context, relay)]);
    expect(sent.sort()).toEqual([0, 1, 2, 3, 4, 5].map((index) => `person${index}@example.org`));
  });

  it("recognises a request accepted again after its earlier acceptance expired", async () => {
    const { storage } = harness.context;
    const now = harness.clock.now();
    const entry = { requestFingerprint: randomBytes(32), epochId: "2026-10-22" };
    await storage.putCachedIssuance({ ...entry, expiresAt: new Date(now.getTime() - 1000) });
    expect(await storage.getCachedIssuance(entry.requestFingerprint, now)).toBeUndefined();
    await storage.putCachedIssuance({ ...entry, epochId: "2026-10-29", expiresAt: new Date(now.getTime() + 60_000) });
    expect(await storage.getCachedIssuance(entry.requestFingerprint, now)).toEqual({ epochId: "2026-10-29" });
  });

  it("never registers a deleted account's id again", async () => {
    const key = ed25519PublicKey();
    const first = await register(key);
    expect(first.response.status).toBe(200);
    const session = /s=([^;]+)/.exec(first.response.headers.get("set-cookie") ?? "")![1]!;
    expect((await call("DELETE", "/api/account", `s=${session}`)).status).toBe(200);
    expect(await harness.context.storage.getAccount(first.accountId)).toBeUndefined();

    const again = await register(key);
    expect(again.accountId).toBe(first.accountId);
    expect(again.response.status).toBe(400);
    expect(await harness.context.storage.getAccount(first.accountId)).toBeUndefined();

    // A deletion that commits after the first check and before the registration's own write is seen inside it.
    const exists = harness.context.storage.deletedAccountExists;
    harness.context.storage.deletedAccountExists = async () => false;
    try {
      const raced = await register(key);
      expect(raced.response.status).toBe(400);
    } finally {
      harness.context.storage.deletedAccountExists = exists;
    }
    expect(await harness.context.storage.getAccount(first.accountId)).toBeUndefined();
  });

  it("refuses plainly a second registration of the same key or passkey, at once or after the first", async () => {
    const key = ed25519PublicKey();
    const sameKey = await Promise.all([register(key), register(key)]);
    expect(sameKey.map(({ response }) => response.status).sort()).toEqual([200, 400]);
    expect((await register(key)).response.status).toBe(400);

    const credentialId = randomBytes(16);
    const samePasskey = await Promise.all([
      register(ed25519PublicKey(), app, undefined, undefined, credentialId),
      register(ed25519PublicKey(), app, undefined, undefined, credentialId),
    ]);
    expect(samePasskey.map(({ response }) => response.status).sort()).toEqual([200, 400]);
    // The refused one leaves no account behind.
    const accounts = await Promise.all(
      samePasskey.map(({ accountId }) => harness.context.storage.getAccount(accountId)),
    );
    expect(accounts.filter(Boolean)).toHaveLength(1);
  });

  it("the administrator's optional account cap says the day is full before the passkey is made, and after", async () => {
    const created = await harness.context.storage.countAccountsCreatedOn(today(harness.context));
    const options = () => call("POST", "/api/auth/register/options", undefined, { intent: "new" });
    const { nonce } = (await (await options()).json()) as { nonce: string };
    const revision = (await harness.context.storage.getSiteLimits()).revision;
    await harness.context.storage.setSiteLimits({ values: { accountsPerDay: created }, revision });
    try {
      const soft = await softRegistration(nonce, ed25519PublicKey());
      // Asked once the cap is reached, and finished with a passkey made before it was.
      for (const refused of [
        await options(),
        await call("POST", "/api/auth/register", undefined, {
          intent: "new",
          nonce,
          response: soft.response,
          prfEnabled: true,
        }),
      ]) {
        expect(refused.status).toBe(503);
        expect(((await refused.json()) as { error: string }).error).toBe("accounts-full");
      }
      expect(await harness.context.storage.getAccount(await deriveAccountId(soft.cose))).toBeUndefined();
    } finally {
      await harness.context.storage.setSiteLimits({ values: {}, revision });
    }
  });

  it("stores only the transports WebAuthn defines, so no registration leaves an archive that import refuses", async () => {
    const source = await createTestDatabase();
    const target = await createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "archive-"));
    try {
      const secret = randomBytes(32);
      const moving = createApp(
        await buildDependencies({
          config: harness.context.config,
          region: portugal,
          storage: source.storage,
          serverSecret: secret,
          mailer: createCaptureMailer(),
        }),
      );
      for (const [sent, stored] of [
        [undefined, []],
        [[null], []],
        [[["usb"]], []],
        [["bogus"], []],
        ["usb", []],
        [["usb", "usb"], ["usb"]],
        [
          ["usb", "nfc", 7, {}, "bogus", "internal"],
          ["internal", "nfc", "usb"],
        ],
      ]) {
        const { response, credentialId } = await register(ed25519PublicKey(), moving, sent);
        expect(response.status, JSON.stringify(sent)).toBe(200);
        expect((await source.storage.getCredential(credentialId))?.transports, JSON.stringify(sent)).toEqual(stored);
      }
      await exportInstance(source.sql, join(directory, "archive"), { secret });
      await importArchive(target.sql, join(directory, "archive"), { secret });
      const transports = ({ sql }: TestDatabase) => sql`select id, transports from credentials order by id`;
      expect(await transports(target)).toEqual(await transports(source));
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await target.drop();
      await source.drop();
    }
  });

  it("asks for ML-DSA, then ES384, then the classical algorithms, and registers no passkey of any other", async () => {
    const options = (await (await call("POST", "/api/auth/register/options", undefined, { intent: "new" })).json()) as {
      options: { pubKeyCredParams: { alg: number }[] };
    };
    expect(options.options.pubKeyCredParams.map((param) => param.alg)).toEqual([-48, -49, -50, -35, -8, -7, -257]);
    const ecKey = async (namedCurve: string, algorithm: number, crv: number) => {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign"]);
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const half = (raw.length - 1) / 2;
      return new Map<number, CborValue>([
        [1, 2],
        [3, algorithm],
        [-1, crv],
        [-2, raw.slice(1, 1 + half)],
        [-3, raw.slice(1 + half)],
      ]);
    };
    expect((await register(await ecKey("P-384", -35, 2))).response.status).toBe(200);
    // ML-DSA-87's is the longest key the site asks for.
    expect((await register(new Map((await testPasskey("ML-DSA-87")).entries))).response.status).toBe(200);
    // ES512: a passkey the library could read, but not one the site asked for.
    expect((await register(await ecKey("P-521", -36, 3))).response.status).toBe(400);
  });

  it("registers no passkey whose id is longer than a petition could name as its author's", async () => {
    expect((await register(ed25519PublicKey(), app, undefined, 1050)).response.status).toBe(200);
    expect((await register(ed25519PublicKey(), app, undefined, 1051)).response.status).toBe(400);
  });

  it("writes a profile only as PostgreSQL holds it, so its archive imports unchanged", async () => {
    const source = await createTestDatabase();
    const target = await createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "archive-"));
    try {
      const secret = randomBytes(32);
      const moved = await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: source.storage,
        serverSecret: secret,
        mailer: createCaptureMailer(),
      });
      const moving = createApp(moved);
      const session = sessionCookie(moved, await register(ed25519PublicKey(), moving));
      const profile = {
        contact: "autora@example.org",
        handle: "autora",
        displayName: "e\u0301\u202e😀",
        bio: "a\r\n\tb😀",
        website: "https://example.org/😀",
        contactRelay: false,
      };
      const put = (change: object) => call("PUT", "/api/account/profile", session, { ...profile, ...change }, moving);
      for (const change of [
        { bio: "a\u0000" },
        { bio: "\ud83d" },
        { displayName: "a\u0000" },
        { displayName: "a\nb" },
        { website: "https://example.org/\u0000" },
        { contact: "https://example.org/\ude00" },
      ])
        expect((await put(change)).status, JSON.stringify(change)).toBe(400);
      expect((await put({})).status).toBe(200);
      await exportInstance(source.sql, join(directory, "archive"), { secret });
      await importArchive(target.sql, join(directory, "archive"), { secret });
      const profiles = ({ sql }: TestDatabase) => sql`select * from author_profiles`;
      expect(await profiles(source)).toMatchObject([profile]);
      expect(await profiles(target)).toEqual(await profiles(source));
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await target.drop();
      await source.drop();
    }
  });

  it("counts the challenge ceiling per kind of purpose", async () => {
    const limited = {
      ...harness.context,
      config: {
        ...harness.context.config,
        rateLimits: { ...harness.context.config.rateLimits, maxOutstandingChallenges: 2 },
      },
    };
    await harness.database.sql`delete from challenges`;
    await issueChallenge(limited, challengePurpose.login);
    await issueChallenge(limited, challengePurpose.login);
    await expect(issueChallenge(limited, challengePurpose.login)).rejects.toThrow();
    // Other kinds still get theirs, including per-petition purposes counted together.
    await issueChallenge(limited, challengePurpose.withdraw);
    await issueChallenge(limited, challengePurpose.export("00000000-0000-4000-8000-00000000000a"));
    await issueChallenge(limited, challengePurpose.export("00000000-0000-4000-8000-00000000000b"));
    await expect(
      issueChallenge(limited, challengePurpose.export("00000000-0000-4000-8000-00000000000c")),
    ).rejects.toThrow();
    harness.clock.advanceMinutes(5 + 2 * harness.context.settings().slotMinutes); // expired ones no longer count
    await expect(issueChallenge(limited, challengePurpose.login)).resolves.toHaveLength(32);
  });

  it("serves only the members changed after a cached checkpoint", async () => {
    const sql = harness.database.sql;
    await sql`insert into identity_commitments (group_id, commitment, batch_no) values
      ('members', '1001', 96), ('members', '1002', 96), ('members', '1003', 97)`;
    // Both in a slot that has closed, so both are public.
    await sql`insert into group_roots (group_id, batch_no, root, size, slot_no, slot_minutes) values
      ('members', 96, '11', 2, 1, 15), ('members', 97, '12', 3, 1, 15)`;
    const full = (await (await call("GET", "/api/groups/members")).json()) as {
      from: number;
      commitments: string[];
      leafCount: number;
      checkpoint: { batchNo: number; leafCount: number };
      capacity: number;
    };
    expect(full).toMatchObject({ from: 0, commitments: ["1001", "1002", "1003"], leafCount: 3 });
    expect(full.checkpoint).toEqual({ batchNo: 96, leafCount: 2 });
    expect(full.capacity).toBe(2 ** harness.context.config.treeDepth);
    const since = (await (await call("GET", "/api/groups/members?since=96")).json()) as typeof full;
    expect(since).toMatchObject({ from: 2, commitments: ["1003"], leafCount: 3 });
    // Not a checkpoint: the whole group, so a precise batch number never travels.
    expect(((await (await call("GET", "/api/groups/members?since=97")).json()) as typeof full).from).toBe(0);
  });
  it("applies a custom accent through a same-origin stylesheet the CSP allows", async () => {
    const accented = createApp({
      ...dependencies,
      brand: readBrandFiles({ accentColor: "#123456" }, "."),
    });
    const page = await (await accented.request("/ajuda")).text();
    const link = /<link rel="stylesheet" href="\/brand.css\?v=[^"]+" integrity="([^"]+)"\s*\/?>/.exec(page);
    expect(link).not.toBeNull();
    expect(page).not.toMatch(/<body[^>]*style=/);
    const css = await (await accented.request("/brand.css")).text();
    expect(css).toContain("--accent: #123456");
    const { sriHash } = await import("../src/build/sri.ts");
    expect(sriHash(css)).toBe(link![1]);
    // The address names the content, so a cached copy is never checked against another accent's hash.
    expect(link![0]).toContain(`?v=${encodeURIComponent(link![1]!)}`);
    expect(await (await app.request("/ajuda")).text()).not.toContain("brand.css");
  });

  describe("a passkey removed on another device authorizes nothing that commits after the removal", () => {
    type Passkey = Pick<Member, "accountId" | "credentialId">;

    /** A new account with `count` passkeys: the first registered through the API, the others stored directly. */
    const accountWithPasskeys = async (count: number) => {
      const first = await register(ed25519PublicKey());
      expect(first.response.status).toBe(200);
      const passkeys: Passkey[] = [{ accountId: first.accountId, credentialId: first.credentialId }];
      while (passkeys.length < count) {
        const credentialId = toBase64Url(randomBytes(16));
        await harness.context.storage.insertCredential({
          id: credentialId,
          accountId: first.accountId,
          publicKey: randomBytes(77),
          counter: 0,
          transports: [],
          prfCapable: true,
          createdDay: today(harness.context),
        });
        passkeys.push({ accountId: first.accountId, credentialId });
      }
      return passkeys;
    };

    /** The backend waiting on a lock that `holder` holds, once there is one. */
    const waiterOn = async (holder: number) => {
      for (let attempt = 0; attempt < 500; attempt++) {
        const [waiter] = await harness.database.sql<{ pid: number }[]>`select pid from pg_stat_activity
          where ${holder} = any(pg_blocking_pids(pid))`;
        if (waiter) return waiter.pid;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("expected database lock wait did not occur");
    };

    /**
     * Removes `target` through the API in a transaction held open until `contender` waits on it, then lets the removal
     * commit first and returns the contender's response (it passed the session check while the passkey existed).
     */
    const afterRemoval = async (remover: Passkey, target: string, contender: () => ReturnType<typeof call>) => {
      const { sql } = harness.database;
      const lockId = randomInt(2_000_000, 3_000_000);
      const control = await sql.reserve();
      const [holder] = await control<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const controlPid = holder!.pid;
      await control`select pg_advisory_lock(${lockId})`;
      await sql.unsafe(`create function hold_removal() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(${lockId}); return old; end $$;
        create trigger hold_removal before delete on credentials for each row execute function hold_removal()`);
      try {
        const removing = call("DELETE", `/api/account/credentials/${encodeURIComponent(target)}`, cookie(remover));
        const removerPid = await waiterOn(controlPid);
        const contending = Promise.resolve(contender());
        await Promise.race([
          waiterOn(removerPid),
          contending.then(() => {
            throw new Error("the contender finished before the removal committed");
          }),
        ]);
        await control`select pg_advisory_unlock(${lockId})`;
        expect((await removing).status).toBe(200);
        return await contending;
      } finally {
        await control`select pg_advisory_unlock_all()`;
        control.release();
        await sql.unsafe("drop trigger hold_removal on credentials; drop function hold_removal()");
      }
    };

    const refusedAsSignedOut = async (response: Response) => {
      expect(response.status).toBe(401);
      expect(((await response.json()) as { error: string }).error).toBe("session-needed");
    };

    it("refuses a passkey added from the removed passkey's session", async () => {
      const [removed, remaining] = (await accountWithPasskeys(2)) as [Passkey, Passkey];
      const options = (await (
        await call("POST", "/api/auth/register/options", cookie(removed), { intent: "add" })
      ).json()) as { nonce: string };
      const added = await softRegistration(options.nonce, ed25519PublicKey());
      const response = await afterRemoval(remaining, removed.credentialId, () =>
        call("POST", "/api/auth/register", cookie(removed), {
          intent: "add",
          nonce: options.nonce,
          response: added.response,
          prfEnabled: true,
        }),
      );
      await refusedAsSignedOut(response);
      expect(await harness.context.storage.getCredential(added.response.id)).toBeUndefined();
    });

    it("holds an account to its most passkeys", async () => {
      const [first] = (await accountWithPasskeys(MAX_CREDENTIALS_PER_ACCOUNT)) as [Passkey];
      const options = (await (
        await call("POST", "/api/auth/register/options", cookie(first), { intent: "add" })
      ).json()) as { nonce: string };
      const added = await softRegistration(options.nonce, ed25519PublicKey());
      const response = await call("POST", "/api/auth/register", cookie(first), {
        intent: "add",
        nonce: options.nonce,
        response: added.response,
        prfEnabled: true,
      });
      expect(response.status).toBe(409);
      // The refusal says what is full and how many there may be.
      expect(await response.json()).toEqual({
        error: "credentials-full",
        message: said("error.credentials-full", MAX_CREDENTIALS_PER_ACCOUNT),
      });
      expect(await harness.context.storage.getCredential(added.response.id)).toBeUndefined();
    });

    it("holds an account to its most blobs of a kind", async () => {
      const [passkey] = (await accountWithPasskeys(1)) as [Passkey];
      await harness.database.sql`insert into drafts (account_id, blob_id, data, updated_day)
        select ${passkey.accountId}, 'd' || n, '\\x00', '2026-10-25'
        from generate_series(1, ${MAX_BLOBS_PER_ACCOUNT}::int) n`;
      const put = (path: string, revision?: null) =>
        call("PUT", `/api/account/blobs/${path}`, cookie(passkey), { data: toBase64Url(randomBytes(48)), revision });
      const refused = await put("draft/more");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: "blobs-full",
        message: said("error.blobs-full.draft", MAX_BLOBS_PER_ACCOUNT),
      });
      // A draft it holds is still written, the vault is counted apart, and a deleted draft makes room.
      expect((await put("draft/d1")).status).toBe(200);
      expect((await put("vault/details", null)).status).toBe(200);
      // The vault's own limit is worded for what it keeps.
      await harness.database.sql`insert into vaults (account_id, blob_id, data, updated_day)
        select ${passkey.accountId}, 'v' || n, '\\x00', '2026-10-25'
        from generate_series(1, ${MAX_BLOBS_PER_ACCOUNT}::int - 1) n`;
      expect(await (await put("vault/more", null)).json()).toEqual({
        error: "blobs-full",
        message: said("error.blobs-full.vault", MAX_BLOBS_PER_ACCOUNT),
      });
      await harness.context.storage.deleteBlob("draft", passkey.accountId, "d2");
      expect((await put("draft/more")).status).toBe(200);
    });

    it("refuses a first keyring from the removed passkey's session", async () => {
      const [removed, remaining] = (await accountWithPasskeys(2)) as [Passkey, Passkey];
      const keys = await keyringWriteKeyPair(randomBytes(32), removed.accountId);
      const body = {
        encryptedKeyring: toBase64Url(randomBytes(64)),
        passkeyWraps: { [removed.credentialId]: toBase64Url(randomBytes(40)) },
        recovery: { wrap: toBase64Url(randomBytes(40)), publicKey: toBase64Url(randomBytes(32)) },
        writePublicKey: toBase64Url(keys.publicKey),
      };
      const writeSignature = toBase64Url(
        await signKeyringWrite(keys, { accountId: removed.accountId, revision: 0, ...body }),
      );
      const response = await afterRemoval(remaining, removed.credentialId, () =>
        call("PUT", "/api/account/keyring", cookie(removed), { revision: 0, ...body, writeSignature }),
      );
      await refusedAsSignedOut(response);
      expect(await harness.context.storage.getKeyring(removed.accountId)).toBeUndefined();
    });

    it("refuses a removal from the removed passkey's session", async () => {
      const [remover, removed, other] = (await accountWithPasskeys(3)) as [Passkey, Passkey, Passkey];
      const response = await afterRemoval(remover, removed.credentialId, () =>
        call("DELETE", `/api/account/credentials/${encodeURIComponent(other.credentialId)}`, cookie(removed)),
      );
      await refusedAsSignedOut(response);
      expect(await harness.context.storage.getCredential(other.credentialId)).toBeDefined();
    });

    it("refuses deleting the account from the removed passkey's session", async () => {
      const [removed, remaining] = (await accountWithPasskeys(2)) as [Passkey, Passkey];
      const response = await afterRemoval(remaining, removed.credentialId, () =>
        call("DELETE", "/api/account", cookie(removed)),
      );
      await refusedAsSignedOut(response);
      expect(await harness.context.storage.getAccount(removed.accountId)).toBeDefined();
    });

    it("refuses a blob or a profile written from the removed passkey's session", async () => {
      const [removed, remaining] = (await accountWithPasskeys(2)) as [Passkey, Passkey];
      const blob = await afterRemoval(remaining, removed.credentialId, () =>
        call("PUT", "/api/account/blobs/draft/one", cookie(removed), { data: toBase64Url(randomBytes(48)) }),
      );
      await refusedAsSignedOut(blob);
      expect(await harness.context.storage.getBlob("draft", removed.accountId, "one")).toBeUndefined();

      const [stale, holder] = (await accountWithPasskeys(2)) as [Passkey, Passkey];
      const handle = `perfil-${randomInt(100_000, 999_999)}`;
      const profile = await afterRemoval(holder, stale.credentialId, () =>
        call("PUT", "/api/account/profile", cookie(stale), {
          contact: "autora@example.org",
          handle,
          displayName: "Autora",
          bio: "",
          website: "",
          contactRelay: false,
        }),
      );
      await refusedAsSignedOut(profile);
      expect(await harness.context.storage.getProfileByHandle(handle)).toBeUndefined();
    });
  });
});
