// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { computeProtocolVectors } from "./vectors.ts";
import {
  toBase64Url,
  utf8,
  LABELS,
  sharedListLabel,
  PETITION_DOCUMENT_SCHEMA,
  computeVersionHash,
  blindTicket,
  decryptBlob,
  decryptKeyring,
  deriveAccountId,
  deriveKek,
  deriveTicketTokenV2,
  encryptBlob,
  encryptKeyring,
  finalizeTicket,
  formatRecoveryCode,
  fromHex,
  generateAccountMasterKey,
  generateRecoveryCode,
  generateTicketKeyPair,
  importTicketPublicKey,
  newKeyring,
  publishChallenge,
  parseRecoveryCode,
  randomBytes,
  recoveryWrappingKey,
  renewalChallenge,
  limitsChallenge,
  moderationBatchChallenge,
  signingMessage,
  signingScope,
  toHex,
  unwrapAccountMasterKey,
  unwrapPetitionKey,
  verifyPublishEvidence,
  verifyTicket,
  withdrawalMessage,
  wrapAccountMasterKey,
  wrapForRecovery,
  wrapPetitionKey,
} from "../src/index.ts";
import { blindSignTicket } from "../src/protocol/ticket-signing.ts";

const vectors = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8")) as Record<string, string>;
const bytes32 = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

describe("pinned protocol vectors", () => {
  it("match vectors.json", async () => {
    expect(await computeProtocolVectors()).toEqual(vectors);
  });
  it("every label is versioned and unique", () => {
    const values = [...Object.values(LABELS), ...(["name", "key", "chunk", "link"] as const).map(sharedListLabel)];
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) expect(value).toMatch(/^petitions\/[a-z0-9-]+\/v1$/);
  });
  it("signs each kind of administrator action under its own label", async () => {
    expect([LABELS.moderationBatch, LABELS.limits, LABELS.renewal]).toEqual([
      "petitions/moderation-batch/v1",
      "petitions/limits/v1",
      "petitions/renewal/v1",
    ]);
    const nonce = bytes32(1);
    const limits = { values: { admissionsPerDay: 1 }, expectedRevision: 0 };
    expect(toHex(await limitsChallenge(limits, nonce))).toBe(
      "4f045ed1202ea21e3f727094872a3cc0a539128346bfdad12b980624803727d2",
    );
    const renewal = { family: "members", overlapDays: 7, closeAtSize: null };
    expect(toHex(await renewalChallenge(renewal, nonce))).toBe(
      "ba7f7ae39440dd9f49acdf18179930c86871f160e3142c55aa7980c4d2bba990",
    );
    const batch = { items: [], category: null, policyVersion: "1", noteHash: "" };
    expect(toHex(await moderationBatchChallenge("block", batch, nonce))).toBe(
      "f0b4764e72da70a8e1c2062f92ec5b7015928184f5b84aba324f7831349b466e",
    );
  });
  it("binds administrator renewal consent to the target family, overlap and nonce", async () => {
    const content = { family: "members", overlapDays: 7, closeAtSize: null };
    const challenge = toHex(await renewalChallenge(content, bytes32(1)));
    expect(challenge).not.toBe(toHex(await renewalChallenge({ ...content, family: "other" }, bytes32(1))));
    expect(challenge).not.toBe(toHex(await renewalChallenge({ ...content, overlapDays: 8 }, bytes32(1))));
    expect(challenge).not.toBe(toHex(await renewalChallenge({ ...content, closeAtSize: 100 }, bytes32(1))));
    expect(challenge).not.toBe(toHex(await renewalChallenge(content, bytes32(2))));
  });
  it("verifies publish evidence over the very challenge the author signs, in the same order", async () => {
    const versionHash = bytes32(1);
    const [undertaking, ciphertext, statement] = [bytes32(2), bytes32(3), bytes32(4)];
    const signed = await publishChallenge(versionHash, undertaking, ciphertext, statement);
    const seen: string[] = [];
    const verify = (challenge: Uint8Array, assertion: string) => {
      seen.push(toHex(challenge));
      return Promise.resolve(assertion === "signature" && toHex(challenge) === toHex(signed));
    };
    const evidence = (u: Uint8Array, c: Uint8Array, m: Uint8Array) => ({
      undertakingHash: toHex(u),
      authorCiphertextHash: toHex(c),
      authorStatementHash: toHex(m),
      assertion: "signature",
    });
    expect(await verifyPublishEvidence(versionHash, evidence(undertaking, ciphertext, statement), verify)).toBe(true);
    expect(seen).toEqual([toHex(signed)]);
    // The same three hashes in another order are another challenge.
    for (const [u, c, m] of [
      [ciphertext, undertaking, statement],
      [undertaking, statement, ciphertext],
      [statement, ciphertext, undertaking],
    ] as const)
      expect(await verifyPublishEvidence(versionHash, evidence(u, c, m), verify)).toBe(false);
    // Malformed evidence from the server answers no, and never throws.
    const good = evidence(undertaking, ciphertext, statement);
    for (const hash of ["zz", "00", "AB".repeat(32), `${toHex(undertaking)}00`])
      for (const field of ["undertakingHash", "authorCiphertextHash", "authorStatementHash"] as const)
        expect(await verifyPublishEvidence(versionHash, { ...good, [field]: hash }, verify)).toBe(false);
  });
  it("leaves the contact opening out of a plain document only; any other value is hashed as itself or refused", async () => {
    const document = { schema: PETITION_DOCUMENT_SCHEMA, title: "t" };
    const hash = toHex(await computeVersionHash(document));
    expect(toHex(await computeVersionHash({ ...document, contactOpening: { salt: "s" } }))).toBe(hash);
    const empty = toHex(await computeVersionHash({}));
    for (const value of [123, [], "ab", null]) expect(toHex(await computeVersionHash(value))).not.toBe(empty);
    expect(toHex(await computeVersionHash("ab"))).not.toBe(toHex(await computeVersionHash({ 0: "a", 1: "b" })));
    expect(() => computeVersionHash(new Date(0))).toThrow(TypeError);
  });
  it("different petitions give different scopes; signing and withdrawal messages differ", async () => {
    expect(toHex(await signingScope("a"))).not.toBe(toHex(await signingScope("b")));
    const versionHash = bytes32(1);
    expect(toHex(await signingMessage(versionHash, bytes32(2), bytes32(3)))).not.toBe(
      toHex(await withdrawalMessage("p", versionHash, bytes32(3))),
    );
  });
});

describe("key hierarchy", () => {
  it("wraps the AMK under a PRF-derived KEK and recovery code", async () => {
    const accountId = await deriveAccountId(bytes32(1));
    const kek = await deriveKek(randomBytes(32), accountId);
    const amk = generateAccountMasterKey();
    const wrapped = await wrapAccountMasterKey(kek, amk, accountId, { kind: "passkey", credentialId: "cred-1" });
    expect(await unwrapAccountMasterKey(kek, wrapped, accountId, { kind: "passkey", credentialId: "cred-1" })).toEqual(
      amk,
    );
    await expect(
      unwrapAccountMasterKey(kek, wrapped, accountId, { kind: "passkey", credentialId: "cred-2" }),
    ).rejects.toThrow();

    const code = generateRecoveryCode();
    const codeBytes = parseRecoveryCode(code.toLowerCase().replace(/-/g, " "));
    expect(codeBytes).toBeDefined();
    const recoveryWrap = await wrapForRecovery(codeBytes!, amk, accountId);
    // Opened as the recovery sign-in opens it: the code's wrapping key and the recovery kind.
    const recoveryKey = await recoveryWrappingKey(codeBytes!, accountId);
    expect(await unwrapAccountMasterKey(recoveryKey, recoveryWrap, accountId, { kind: "recovery" })).toEqual(amk);
    // A passkey whose credential id is "recovery" is still a passkey: its wrap is not the recovery wrap.
    await expect(
      unwrapAccountMasterKey(recoveryKey, recoveryWrap, accountId, { kind: "passkey", credentialId: "recovery" }),
    ).rejects.toThrow();
  });
  it("recovery code parsing", () => {
    const bytes = fromHex("00112233445566778899aabbccddeeff");
    const code = formatRecoveryCode(bytes);
    expect(code).toMatch(/^([A-Z2-7]{4}-){6}[A-Z2-7]{2}$/);
    expect(parseRecoveryCode(code)).toEqual(bytes);
    expect(parseRecoveryCode(code.replace(/O/g, "0").replace(/I/g, "1").replace(/B/g, "8"))).toEqual(bytes);
    expect(parseRecoveryCode("ABCD")).toBeUndefined();
    expect(parseRecoveryCode(code.slice(0, -1) + "B")).toBeUndefined();
    expect(() => formatRecoveryCode(new Uint8Array(3))).toThrow(RangeError);
  });
  it("keyring, petition keys and padded blobs", async () => {
    const amk = generateAccountMasterKey();
    const keyring = newKeyring();
    keyring.petitionKeys["p1"] = "abc";
    expect(await decryptKeyring(amk, "acc", await encryptKeyring(amk, "acc", keyring))).toEqual(keyring);
    // The site stores the keyring and so sees its size: it is the same with no device slot taken and with
    // every slot at the default limit, so the size does not count an account's devices.
    const slot = (index: number) => ({ device: toBase64Url(new Uint8Array(16).fill(index)), at: 1_763_800_000_000 });
    const signer = newKeyring();
    const threeDevices = { ...signer, slots: { 0: slot(0), 1: slot(1), 2: slot(2) } };
    const stored = await encryptKeyring(amk, "acc", signer);
    expect((await encryptKeyring(amk, "acc", threeDevices)).length).toBe(stored.length);
    expect(stored.length).toBe(512 + 28);
    expect(await decryptKeyring(amk, "acc", await encryptKeyring(amk, "acc", threeDevices))).toEqual(threeDevices);
    // A keyring stored without padding is refused, never read as if it had some.
    const { aeadEncrypt, additionalData } = await import("../src/primitives/aead.ts");
    const bare = await aeadEncrypt(amk, utf8(JSON.stringify(signer)), additionalData(LABELS.identity, "acc"));
    await expect(decryptKeyring(amk, "acc", bare)).rejects.toThrow(TypeError);
    const wrappedKey = await wrapPetitionKey(amk, "p1", bytes32(3));
    expect(await unwrapPetitionKey(amk, "p1", wrappedKey)).toEqual(bytes32(3));
    await expect(unwrapPetitionKey(amk, "p2", wrappedKey)).rejects.toThrow();
    const small = await encryptBlob(amk, LABELS.vault, "acc", { name: "Ana" });
    const larger = await encryptBlob(amk, LABELS.vault, "acc", {
      name: "Ana Maria Ferreira",
    });
    expect(small.length).toBe(larger.length);
    expect(await decryptBlob(amk, LABELS.vault, "acc", larger)).toEqual({
      name: "Ana Maria Ferreira",
    });
    const unpadded = await (
      await import("../src/primitives/aead.ts")
    ).aeadEncrypt(
      amk,
      new Uint8Array(4),
      (await import("../src/primitives/aead.ts")).additionalData(LABELS.vault, "acc"),
    );
    await expect(decryptBlob(amk, LABELS.vault, "acc", unpadded)).rejects.toThrow(TypeError);
  });
  it("opens a blob only under the record id it was sealed for", async () => {
    const amk = generateAccountMasterKey();
    const review = await encryptBlob(amk, LABELS.vault, "acc", { kept: 1 }, 1024, "review:a");
    expect(await decryptBlob(amk, LABELS.vault, "acc", review, "review:a")).toEqual({ kept: 1 });
    await expect(decryptBlob(amk, LABELS.vault, "acc", review, "review:b")).rejects.toThrow();
    await expect(decryptBlob(amk, LABELS.vault, "acc", review)).rejects.toThrow();
  });
});

describe("blind tickets (RFC 9474)", () => {
  it("pins randomized SHA-384 PSS: 3072-bit RSA, exponent 65537, 32-byte prefix and 48-byte salt", async () => {
    const keys = await generateTicketKeyPair();
    const publicKey = await importTicketPublicKey(keys.publicKeySpki);
    const privateKey = keys.privateKeyPkcs8;
    const algorithm = publicKey.algorithm as RsaHashedKeyAlgorithm;
    expect(algorithm.name).toBe("RSA-PSS");
    expect(algorithm.hash.name).toBe("SHA-384");
    expect(algorithm.modulusLength).toBe(3072);
    expect(Array.from(algorithm.publicExponent)).toEqual([1, 0, 1]);
    const token = bytes32(7);
    const first = await blindTicket(publicKey, token);
    const second = await blindTicket(publicKey, token);
    expect(first.randomizer).toHaveLength(32);
    expect(first.randomizer).not.toEqual(second.randomizer);
    const signature = await finalizeTicket(publicKey, token, first, await blindSignTicket(privateKey, first.blinded));
    const prepared = new Uint8Array([...first.randomizer, ...token]);
    expect(
      await crypto.subtle.verify({ name: "RSA-PSS", saltLength: 48 }, publicKey, new Uint8Array(signature), prepared),
    ).toBe(true);
    expect(
      await crypto.subtle.verify({ name: "RSA-PSS", saltLength: 0 }, publicKey, new Uint8Array(signature), prepared),
    ).toBe(false);
    expect(
      await crypto.subtle.verify(
        { name: "RSA-PSS", saltLength: 48 },
        publicKey,
        new Uint8Array(signature),
        new Uint8Array(token),
      ),
    ).toBe(false);
  });

  it("issues, finalises and verifies a ticket bound to its token", async () => {
    const keys = await generateTicketKeyPair();
    const publicKey = await importTicketPublicKey(keys.publicKeySpki);
    const privateKey = keys.privateKeyPkcs8;
    const token = await deriveTicketTokenV2({ epochId: "e", salt: bytes32(3) });
    const blinded = await blindTicket(publicKey, token);
    expect(toHex(blinded.blinded)).not.toContain(toHex(token));
    const blindSignature = await blindSignTicket(privateKey, blinded.blinded);
    const signature = await finalizeTicket(publicKey, token, blinded, blindSignature);
    expect(await verifyTicket(publicKey, token, blinded.randomizer, signature)).toBe(true);

    for (const change of ["epochId", "salt"] as const) {
      const changed = await deriveTicketTokenV2({
        epochId: change === "epochId" ? "other" : "e",
        salt: change === "salt" ? bytes32(9) : bytes32(3),
      });
      expect(await verifyTicket(publicKey, changed, blinded.randomizer, signature)).toBe(false);
    }
    expect(await verifyTicket(publicKey, token, new Uint8Array(5), signature)).toBe(false);
    expect(await verifyTicket(publicKey, token, blinded.randomizer, new Uint8Array(3))).toBe(false);
    const otherKeys = await generateTicketKeyPair();
    const otherPublic = await importTicketPublicKey(otherKeys.publicKeySpki);
    await expect(finalizeTicket(otherPublic, token, blinded, blindSignature)).rejects.toThrow();
    const wrongKeyType = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    expect(await verifyTicket(wrongKeyType.publicKey, token, blinded.randomizer, signature)).toBe(false);
  });

  it("refuses an epoch key that is not 3072-bit RSA with exponent 65537", async () => {
    for (const [modulusLength, publicExponent] of [
      [2048, [1, 0, 1]],
      [4096, [1, 0, 1]],
      [3072, [3]],
    ] as const) {
      const pair = await crypto.subtle.generateKey(
        { name: "RSA-PSS", hash: "SHA-384", modulusLength, publicExponent: Uint8Array.from(publicExponent) },
        true,
        ["sign", "verify"],
      );
      const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
      await expect(importTicketPublicKey(spki)).rejects.toThrow(RangeError);
    }
  });

  it("blind-signs only a value as long as the modulus", async () => {
    const keys = await generateTicketKeyPair();
    const privateKey = keys.privateKeyPkcs8;
    for (const length of [1, 383, 385]) {
      await expect(blindSignTicket(privateKey, new Uint8Array(length).fill(2))).rejects.toThrow(RangeError);
    }
  });
});

describe("recovery sign-in key", () => {
  it("derives a stable layered key from the code and verifies signatures over nonces", async () => {
    const { recoveryAuthKeyPair, signRecoveryChallenge, verifyRecoveryChallenge } = await import("../src/index.ts");
    const code = parseRecoveryCode(generateRecoveryCode())!;
    const first = await recoveryAuthKeyPair(code);
    const second = await recoveryAuthKeyPair(code);
    expect(first.publicKey).toEqual(second.publicKey);
    const nonce = randomBytes(32);
    const signature = await signRecoveryChallenge(first, nonce);
    expect([first.publicKey.length, signature.length]).toEqual([1363, 2516]);
    expect(await verifyRecoveryChallenge(first.publicKey, nonce, signature)).toBe(true);
    expect(await verifyRecoveryChallenge(first.publicKey, nonce, signature.subarray(0, 96))).toBe(false);
    expect(await verifyRecoveryChallenge(first.publicKey, randomBytes(32), signature)).toBe(false);
    expect(await verifyRecoveryChallenge(new Uint8Array(3), nonce, signature)).toBe(false);
  });
});
