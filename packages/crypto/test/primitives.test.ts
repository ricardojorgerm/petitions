// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import {
  concatBytes,
  decodeBase32,
  encodeBase32,
  fromHex,
  fromUtf8,
  hkdfSha256,
  randomBytes,
  randomInteger,
  toHex,
  utf8,
} from "../src/index.ts";

describe("HKDF-SHA-256 (RFC 5869)", () => {
  it("test case 1", async () => {
    const okm = await hkdfSha256(
      new Uint8Array(22).fill(0x0b),
      fromHex("000102030405060708090a0b0c"),
      fromHex("f0f1f2f3f4f5f6f7f8f9"),
      42,
    );
    expect(toHex(okm)).toBe("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
  });
});

describe("Base32 (RFC 4648)", () => {
  it("encodes the RFC 4648 vectors and refuses a malformed one", () => {
    const vectors: Array<[string, string]> = [
      ["", ""],
      ["f", "MY"],
      ["fo", "MZXQ"],
      ["foo", "MZXW6"],
      ["foob", "MZXW6YQ"],
      ["fooba", "MZXW6YTB"],
      ["foobar", "MZXW6YTBOI"],
    ];
    for (const [plain, base32] of vectors) {
      expect(encodeBase32(utf8(plain))).toBe(base32);
      expect(fromUtf8(decodeBase32(base32))).toBe(plain);
    }
    expect(() => decodeBase32("abc")).toThrow();
  });
});

describe("randomness", () => {
  it("produces bytes and bounded integers", () => {
    expect(randomBytes(16)).toHaveLength(16);
    for (let index = 0; index < 200; index++) {
      const value = randomInteger(3, 7);
      expect(value).toBeGreaterThanOrEqual(3);
      expect(value).toBeLessThanOrEqual(7);
    }
    expect(() => randomInteger(5, 1)).toThrow(RangeError);
    // Bounds that are not integers would give a value that is not one.
    for (const [minimum, maximum] of [
      [1.5, 3.5],
      [1, 2.5],
      [0, 2 ** 32],
    ])
      expect(() => randomInteger(minimum!, maximum!)).toThrow(RangeError);
  });
});

describe("random identifiers", async () => {
  const { randomToken } = await import("../src/index.ts");
  it("token shapes", () => {
    expect(randomToken(16)).toHaveLength(22);
    expect(randomToken()).toHaveLength(43);
  });
});

describe("transparency entries", async () => {
  const { chainedTransparencyPayload, parseTransparencyPayload } = await import("../src/protocol/protocol.ts");
  const body = (fields: Record<string, unknown>) => JSON.stringify({ day: "2026-11-01", data: {}, ...fields });
  it("reads a payload only when its outer kind and petition say exactly what it says", () => {
    const payload = body({ kind: "retrieval", petitionId: "p", data: { exportNo: 1 } });
    expect(chainedTransparencyPayload({ kind: "retrieval", petitionId: "p", payload })).toEqual({
      kind: "retrieval",
      petitionId: "p",
      day: "2026-11-01",
      data: { exportNo: 1 },
    });
    expect(chainedTransparencyPayload({ kind: "publish", petitionId: "p", payload })).toBeUndefined();
    expect(chainedTransparencyPayload({ kind: "retrieval", petitionId: null, payload })).toBeUndefined();
    expect(
      chainedTransparencyPayload({
        kind: "limits",
        petitionId: null,
        payload: body({ kind: "limits", petitionId: null }),
      }),
    ).toEqual({ kind: "limits", petitionId: null, day: "2026-11-01", data: {} });
  });
  it("reads a payload only on the day its outer row says, when the row says one", () => {
    const payload = body({ kind: "retrieval", petitionId: "p" });
    expect(
      chainedTransparencyPayload({ kind: "retrieval", petitionId: "p", day: "2026-11-01", payload }),
    ).toBeDefined();
    expect(
      chainedTransparencyPayload({ kind: "retrieval", petitionId: "p", day: "2026-11-02", payload }),
    ).toBeUndefined();
  });
  it("reads only the shape every entry chains: its kind, petition and day, and its values under data", () => {
    for (const bad of [
      "",
      "[]",
      "null",
      "1",
      "{",
      body({ kind: 1, petitionId: null }),
      body({ kind: "limits", petitionId: null, day: 1 }),
      body({ kind: "limits", petitionId: 1 }),
      body({ kind: "limits", petitionId: null, data: [] }),
      JSON.stringify({ kind: "limits", petitionId: null, day: "2026-11-01" }),
      // A payload names its petition, or says it names none.
      body({ kind: "limits" }),
    ])
      expect(parseTransparencyPayload(bad)).toBeUndefined();
  });
});

describe("rejection sampling", () => {
  it("stays in range when most draws are rejected", () => {
    for (let index = 0; index < 64; index++) {
      const value = randomInteger(0, 2 ** 31 + 2 ** 30);
      expect(value).toBeLessThanOrEqual(2 ** 31 + 2 ** 30);
    }
  });
});

describe("keyring write authority", () => {
  it("signs a write with the key every holder of the master key derives, and nothing else verifies", async () => {
    const {
      keyringWriteKeyPair,
      signKeyringWrite,
      verifyKeyringWrite,
      randomBytes: random,
    } = await import("../src/index.ts");
    const amk = random(32);
    const keys = await keyringWriteKeyPair(amk, "account");
    expect((await keyringWriteKeyPair(amk, "account")).publicKey).toEqual(keys.publicKey);
    expect((await keyringWriteKeyPair(amk, "other")).publicKey).not.toEqual(keys.publicKey);
    const body = { accountId: "account", revision: 3, encryptedKeyring: "AAAA" };
    const signature = await signKeyringWrite(keys, body);
    // The suite's descriptor, then ES384 and ML-DSA-44 side by side: 2 + 49 + 1,312 bytes of key, 96 + 2,420 of signature.
    expect([keys.publicKey.length, signature.length]).toEqual([1363, 2516]);
    expect(keys.publicKey.subarray(0, 2)).toEqual(Uint8Array.of(1, 1));
    expect(await verifyKeyringWrite(keys.publicKey, body, signature)).toBe(true);
    expect(await verifyKeyringWrite(keys.publicKey, { ...body, revision: 4 }, signature)).toBe(false);
    expect(await verifyKeyringWrite(random(5), body, signature)).toBe(false);
    // ES384 signs deterministically: the same write gets the same ES384 signature.
    expect((await signKeyringWrite(keys, body)).subarray(0, 96)).toEqual(signature.subarray(0, 96));
    // A key of the suite's size whose parts are all zero is no point and no lattice key: it signs nothing.
    const zero = concatBytes(Uint8Array.of(1, 1), new Uint8Array(1361));
    expect(await verifyKeyringWrite(zero, body, new Uint8Array(2516))).toBe(false);
  });

  it("needs both signatures, each over a message naming both keys and their suite", async () => {
    const {
      keyringWriteKeyPair,
      signKeyringWrite,
      verifyKeyringWrite,
      randomBytes: random,
    } = await import("../src/index.ts");
    const [mine, theirs] = [
      await keyringWriteKeyPair(random(32), "account"),
      await keyringWriteKeyPair(random(32), "account"),
    ];
    const body = { accountId: "account", revision: 1, encryptedKeyring: "AAAA" };
    const [signature, other] = [await signKeyringWrite(mine, body), await signKeyringWrite(theirs, body)];
    expect(await verifyKeyringWrite(mine.publicKey, body, signature.subarray(0, 96))).toBe(false);
    expect(await verifyKeyringWrite(mine.publicKey, body, signature.subarray(96))).toBe(false);
    expect(
      await verifyKeyringWrite(mine.publicKey, body, concatBytes(new Uint8Array(96), signature.subarray(96))),
    ).toBe(false);
    expect(
      await verifyKeyringWrite(mine.publicKey, body, concatBytes(signature.subarray(0, 96), other.subarray(96))),
    ).toBe(false);
    expect(await verifyKeyringWrite(mine.publicKey, body, other)).toBe(false);
    // My ES384 part and their ML-DSA part, each valid alone, do not make a key and signature together.
    const mixedKey = concatBytes(mine.publicKey.subarray(0, 51), theirs.publicKey.subarray(51));
    const mixedSignature = concatBytes(signature.subarray(0, 96), other.subarray(96));
    expect(await verifyKeyringWrite(mixedKey, body, mixedSignature)).toBe(false);
    // The same parts named as another suite, or as none, are not the key that signed.
    for (const descriptor of [Uint8Array.of(1, 2), Uint8Array.of(2, 1), new Uint8Array()])
      expect(await verifyKeyringWrite(concatBytes(descriptor, mine.publicKey.subarray(2)), body, signature)).toBe(
        false,
      );
  });

  it("refuses an ES384 signature altered into its high-S twin, which is just as valid mathematically", async () => {
    const {
      keyringWriteKeyPair,
      signKeyringWrite,
      verifyKeyringWrite,
      randomBytes: random,
    } = await import("../src/index.ts");
    const { p384 } = await import("@noble/curves/nist.js");
    const keys = await keyringWriteKeyPair(random(32), "account");
    const body = { accountId: "account", revision: 1 };
    const signature = await signKeyringWrite(keys, body);
    const lowS = p384.Signature.fromBytes(signature.subarray(0, 96));
    const highS = new p384.Signature(lowS.r, p384.Point.Fn.neg(lowS.s)).toBytes();
    expect(await verifyKeyringWrite(keys.publicKey, body, concatBytes(highS, signature.subarray(96)))).toBe(false);
  });

  it("refuses to sign with a key of no known suite, such as an Ed25519 key alone", async () => {
    const { asSecret, signKeyringWrite, verifyKeyringWrite } = await import("../src/index.ts");
    const { ed25519 } = await import("@noble/curves/ed25519.js");
    const { secretKey, publicKey } = ed25519.keygen();
    const body = { accountId: "account", revision: 2 };
    for (const odd of [
      { publicKey: new Uint8Array(33), privateKey: asSecret(new Uint8Array(33)) },
      { publicKey, privateKey: asSecret(secretKey) },
    ])
      await expect(signKeyringWrite(odd, body)).rejects.toThrow(RangeError);
    expect(await verifyKeyringWrite(publicKey, body, ed25519.sign(new Uint8Array(32), secretKey))).toBe(false);
  });
});
