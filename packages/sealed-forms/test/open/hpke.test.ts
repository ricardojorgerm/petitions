// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { x25519 } from "@hpke/common";
import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { XWing } from "@hpke/hybridkem-x-wing";
import { describe, expect, it, vi } from "vitest";
import { generateKeyPair, keysMatch, openBytes } from "../../src/open/index.ts";
import { sealBytes as sealPortable } from "../../src/primitives/hpke.ts";
import { concatBytes, fromHex, sealBytes, toHex, utf8 } from "../../src/primitives/index.ts";
import { isPublicKey } from "../../src/index.ts";

/** An X25519 key pair: the suite of keys made before X-Wing. */
function x25519Pair(privateKey = crypto.getRandomValues(new Uint8Array(32))) {
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/** A record as sealed to an X25519 key before X-Wing: enc (32 bytes) ‖ ct. */
async function sealX25519(publicKey: Uint8Array, plaintext: Uint8Array, info: string, aad?: Uint8Array) {
  const suite = new CipherSuite({
    kem: new DhkemX25519HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Chacha20Poly1305(),
  });
  const recipientPublicKey = await suite.kem.deserializePublicKey(Uint8Array.from(publicKey));
  const { enc, ct } = await suite.seal(
    { recipientPublicKey, info: utf8(info) },
    Uint8Array.from(plaintext),
    Uint8Array.from(aad ?? []),
  );
  return concatBytes(new Uint8Array(enc), new Uint8Array(ct));
}

/** Format version 1, suite 1: what begins every X-Wing key and record the package writes. */
const X_WING_DESCRIPTOR = Uint8Array.of(1, 1);
/** An X-Wing key as the package writes it: the descriptor, then the KEM's key (the private key's 32-byte seed). */
const xWingKey = (kemKey: Uint8Array) => concatBytes(X_WING_DESCRIPTOR, kemKey);

/** Seals to either suite's key, as the record was made. */
const seal = (publicKey: Uint8Array, plaintext: Uint8Array, info: string, aad?: Uint8Array) =>
  publicKey.length === 32 ? sealX25519(publicKey, plaintext, info, aad) : sealBytes(publicKey, plaintext, info, aad);

/** draft-connolly-cfrg-xwing-kem-11, spec/test-vectors.json. */
const XWING_VECTORS = JSON.parse(readFileSync(new URL("./xwing-draft-vectors.json", import.meta.url), "utf8")) as {
  seed: string;
  sk: string;
  pk: string;
  eseed: string;
  ct: string;
  ss: string;
}[];

describe("HPKE (RFC 9180; X-Wing or X25519, HKDF-SHA256, ChaCha20-Poly1305)", () => {
  it("makes X-Wing keys, round-trips, and fails on wrong key, info or aad", async () => {
    const { publicKey, privateKey } = await generateKeyPair();
    expect([publicKey.length, privateKey.length]).toEqual([1218, 34]);
    expect([toHex(publicKey.subarray(0, 2)), toHex(privateKey.subarray(0, 2))]).toEqual(["0101", "0101"]);
    const other = await generateKeyPair();
    const sealed = await sealBytes(publicKey, utf8("record"), "info", utf8("aad"));
    expect([sealed.length, toHex(sealed.subarray(0, 2))]).toEqual([2 + 1120 + 6 + 16, "0101"]);
    expect(await openBytes(privateKey, sealed, "info", utf8("aad"))).toEqual(utf8("record"));
    await expect(openBytes(other.privateKey, sealed, "info", utf8("aad"))).rejects.toThrow();
    await expect(openBytes(privateKey, sealed, "other", utf8("aad"))).rejects.toThrow();
    await expect(openBytes(privateKey, sealed, "info", utf8("x"))).rejects.toThrow();
    await expect(openBytes(privateKey, sealed.subarray(0, 20), "info")).rejects.toThrow();
    const defaultAad = await sealBytes(publicKey, utf8("x"), "info");
    expect(await openBytes(privateKey, defaultAad, "info")).toEqual(utf8("x"));
  });

  it("opens what the portable cipher sealed, as browsers without the native one do", async () => {
    const { publicKey, privateKey } = await generateKeyPair();
    const sealed = await sealPortable(publicKey, utf8("record"), "info", utf8("aad"));
    expect(await openBytes(privateKey, sealed, "info", utf8("aad"))).toEqual(utf8("record"));
  });

  it("opens with a good key after a key it could not import, and refuses the bad key again", async () => {
    const { publicKey, privateKey } = await generateKeyPair();
    const sealed = await sealBytes(publicKey, utf8("record"), "info");
    const malformed = privateKey.subarray(0, 10);
    await expect(openBytes(malformed, sealed, "info")).rejects.toThrow();
    expect(await openBytes(privateKey, sealed, "info")).toEqual(utf8("record"));
    await expect(openBytes(malformed, sealed, "info")).rejects.toThrow();
    expect(await openBytes(privateKey, sealed, "info")).toEqual(utf8("record"));
    const [failed, opened] = await Promise.allSettled([
      openBytes(malformed, sealed, "info"),
      openBytes(privateKey, sealed, "info"),
    ]);
    expect([failed.status, opened.status]).toEqual(["rejected", "fulfilled"]);
  });

  it("refuses a record with any byte changed, in the encapsulated key or the ciphertext", async () => {
    for (const recipient of [await generateKeyPair(), x25519Pair()]) {
      const sealed = await seal(recipient.publicKey, utf8("record"), "info");
      for (const at of [0, recipient.publicKey.length === 32 ? 31 : 1121, sealed.length - 1]) {
        const tampered = Uint8Array.from(sealed);
        tampered[at]! ^= 1;
        await expect(openBytes(recipient.privateKey, tampered, "info")).rejects.toThrow();
      }
    }
  });

  it("never opens a record sealed under one suite as the other, even with the same 32-byte secret", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const asX25519 = x25519Pair(secret);
    const xWing = new XWing();
    const derived = await xWing.generateKeyPairDerand(Uint8Array.from(secret));
    const asXWing = {
      privateKey: xWingKey(secret),
      publicKey: xWingKey(new Uint8Array(await xWing.serializePublicKey(derived.publicKey))),
    };
    for (const [sealedTo, openedAs] of [
      [asX25519, asXWing],
      [asXWing, asX25519],
    ] as const) {
      const sealed = await seal(sealedTo.publicKey, utf8("record"), "info");
      expect(await openBytes(sealedTo.privateKey, sealed, "info")).toEqual(utf8("record"));
      await expect(openBytes(openedAs.privateKey, sealed, "info")).rejects.toThrow();
    }
  });

  it("names a key's suite by its descriptor, and refuses a wrong length or an unknown version or suite", async () => {
    const recipient = await generateKeyPair();
    const raw = recipient.publicKey.subarray(2);
    for (const key of [recipient.publicKey, xWingKey(new Uint8Array(1216))]) expect(isPublicKey(key)).toBe(true);
    for (const key of [
      new Uint8Array(0),
      raw,
      recipient.publicKey.subarray(1),
      xWingKey(new Uint8Array(1215)),
      xWingKey(new Uint8Array(1217)),
      concatBytes(Uint8Array.of(2, 1), raw),
      concatBytes(Uint8Array.of(1, 2), raw),
    ])
      expect(isPublicKey(key)).toBe(false);
    await expect(sealBytes(recipient.publicKey.subarray(1), utf8("x"), "info")).rejects.toThrow();
    // X25519 keys without a descriptor can only open records.
    await expect(sealBytes(x25519Pair().publicKey, utf8("x"), "info")).rejects.toThrow();
    const sealed = await sealBytes(recipient.publicKey, utf8("x"), "info");
    const wrongTag = Uint8Array.from(recipient.privateKey);
    wrongTag[0]! ^= 1;
    for (const privateKey of [recipient.privateKey.subarray(1), wrongTag, new Uint8Array(33), new Uint8Array(0)]) {
      await expect(openBytes(privateKey, sealed, "info")).rejects.toThrow(RangeError);
      expect(await keysMatch(privateKey, recipient.publicKey)).toBe(false);
    }
  });

  it("refuses a record whose descriptor is stripped or altered, as sealing authenticates it", async () => {
    const recipient = await generateKeyPair();
    const sealed = await sealBytes(recipient.publicKey, utf8("record"), "info");
    const altered = (at: number) => {
      const copy = Uint8Array.from(sealed);
      copy[at]! ^= 2;
      return copy;
    };
    for (const framed of [sealed.subarray(2), altered(0), altered(1)])
      await expect(openBytes(recipient.privateKey, framed, "info")).rejects.toThrow();
    // The same KEM, key and label: framed with the descriptor, only a record sealed with it before `info` opens.
    const cipher = new CipherSuite({ kem: new XWing(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() });
    const recipientPublicKey = await cipher.kem.deserializePublicKey(recipient.publicKey.slice(2));
    const framed = async (info: Uint8Array) => {
      const { enc, ct } = await cipher.seal({ recipientPublicKey, info }, utf8("record"));
      return concatBytes(X_WING_DESCRIPTOR, new Uint8Array(enc), new Uint8Array(ct));
    };
    const bound = await framed(concatBytes(X_WING_DESCRIPTOR, utf8("info")));
    expect(await openBytes(recipient.privateKey, bound, "info")).toEqual(utf8("record"));
    await expect(openBytes(recipient.privateKey, await framed(utf8("info")), "info")).rejects.toThrow();
  });

  it("reads a bare 32-byte key as X25519, even one that begins like a descriptor", async () => {
    expect(isPublicKey(xWingKey(new Uint8Array(30)))).toBe(true);
    const lookalike = x25519Pair(Uint8Array.from(xWingKey(crypto.getRandomValues(new Uint8Array(30)))));
    const sealed = await sealX25519(lookalike.publicKey, utf8("record"), "info");
    expect(await openBytes(lookalike.privateKey, sealed, "info")).toEqual(utf8("record"));
  });

  it("checks a private key against its public key in each suite (RFC 7748 §6.1 and the X-Wing draft's vectors)", async () => {
    const alice = {
      privateKey: fromHex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"),
      publicKey: fromHex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"),
    };
    expect(await keysMatch(alice.privateKey, alice.publicKey)).toBe(true);
    expect(await keysMatch(new Uint8Array(32).fill(1), alice.publicKey)).toBe(false);
    for (const vector of XWING_VECTORS)
      expect(await keysMatch(xWingKey(fromHex(vector.sk)), xWingKey(fromHex(vector.pk)))).toBe(true);
    const pair = await generateKeyPair();
    expect(await keysMatch(pair.privateKey, pair.publicKey)).toBe(true);
    expect(await keysMatch((await generateKeyPair()).privateKey, pair.publicKey)).toBe(false);
    expect(await keysMatch(pair.privateKey, pair.publicKey.subarray(1))).toBe(false);
    // The same seed as an X25519 key never matches the X-Wing public key.
    expect(await keysMatch(pair.privateKey.subarray(2), pair.publicKey)).toBe(false);
  });

  it("seals and opens with each X-Wing draft vector's key pair", async () => {
    for (const vector of XWING_VECTORS) {
      const sealed = await sealBytes(xWingKey(fromHex(vector.pk)), utf8("record"), "info", utf8("aad"));
      expect(await openBytes(xWingKey(fromHex(vector.sk)), sealed, "info", utf8("aad"))).toEqual(utf8("record"));
    }
  });

  it("uses an X-Wing KEM that makes the draft's keys, encapsulations and shared secrets", async () => {
    for (const vector of XWING_VECTORS) {
      const kem = new XWing();
      const pair = await kem.generateKeyPairDerand(fromHex(vector.seed));
      expect(toHex(new Uint8Array(await kem.serializePublicKey(pair.publicKey)))).toBe(vector.pk);
      expect(toHex(new Uint8Array(await kem.serializePrivateKey(pair.privateKey)))).toBe(vector.sk);
      const { enc, sharedSecret } = await kem.encap({
        recipientPublicKey: await kem.deserializePublicKey(fromHex(vector.pk)),
        ekm: fromHex(vector.eseed),
      });
      expect([toHex(new Uint8Array(enc)), toHex(new Uint8Array(sharedSecret))]).toEqual([vector.ct, vector.ss]);
      const decapsulated = await kem.decap({
        enc: fromHex(vector.ct),
        recipientKey: await kem.deserializePrivateKey(fromHex(vector.sk)),
      });
      expect(toHex(new Uint8Array(decapsulated))).toBe(vector.ss);
    }
  });

  const x25519Calls = (spy: { mock: { calls: Parameters<SubtleCrypto["deriveBits"]>[] } }) =>
    spy.mock.calls.filter(([algorithm]) => typeof algorithm !== "string" && algorithm.name === "X25519").length;

  /** `openBytes` as an engine without WebCrypto X25519 has it: a fresh copy of the module, which asks the engine once. */
  async function openBytesWithoutNativeX25519() {
    vi.resetModules();
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(
      new DOMException("X25519 unavailable", "NotSupportedError"),
    );
    return (await import("../../src/open/hpke.ts")).openBytes;
  }

  it("opens X25519 records with the native key, imported once", async () => {
    const aad = utf8("petition version");
    const record = utf8("sealed signature");
    const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
    try {
      const native = x25519Pair();
      const sealed = await sealX25519(native.publicKey, record, "record", aad);
      expect(await openBytes(native.privateKey, sealed, "record", aad)).toEqual(record);
      await expect(openBytes(native.privateKey, sealed, "record", utf8("wrong version"))).rejects.toThrow();
      await expect(openBytes(native.privateKey, sealed, "metadata", aad)).rejects.toThrow();
      await expect(openBytes(native.privateKey, sealed.subarray(0, 20), "record", aad)).rejects.toThrow();
      deriveBits.mockClear();
      expect(await openBytes(Uint8Array.from(native.privateKey), sealed, "record", aad)).toEqual(record);
      // Another buffer with the same key: no new import, so only the opening derives.
      expect(x25519Calls(deriveBits)).toBe(1);
    } finally {
      deriveBits.mockRestore();
    }
  });

  it("opens X25519 records with the JavaScript KEM when the engine has no X25519", async () => {
    const aad = utf8("petition version");
    const record = utf8("sealed signature");
    const openWithout = await openBytesWithoutNativeX25519();
    const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
    try {
      const fallback = x25519Pair();
      const sealed = await sealX25519(fallback.publicKey, record, "record", aad);
      expect(await openWithout(fallback.privateKey, sealed, "record", aad)).toEqual(record);
      expect(await openWithout(fallback.privateKey, sealed, "record", aad)).toEqual(record);
      await expect(openWithout(fallback.privateKey, sealed, "record", utf8("wrong version"))).rejects.toThrow();
      expect(x25519Calls(deriveBits)).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("opens with the key it was called with when the caller wipes or reuses its buffer", async () => {
    const aad = utf8("petition version");
    const without = await openBytesWithoutNativeX25519();
    vi.restoreAllMocks();
    const cases = [
      [generateKeyPair, openBytes],
      [x25519Pair, openBytes],
      [x25519Pair, without],
    ] as const;
    for (const [make, open] of cases) {
      const [recipient, other] = [await make(), await make()];
      const sealed = await seal(recipient.publicKey, utf8("record"), "record", aad);
      const buffer = Uint8Array.from(recipient.privateKey);
      const opening = open(buffer, sealed, "record", aad);
      // Wiped while the key is imported, then reused for another key.
      buffer.fill(0);
      expect(await opening).toEqual(utf8("record"));
      buffer.set(other.privateKey);
      await expect(open(buffer, sealed, "record", aad)).rejects.toThrow();
    }
  });

  it("each seal is fresh", async () => {
    const recipient = await generateKeyPair();
    const first = await sealBytes(recipient.publicKey, utf8("same"), "info");
    const second = await sealBytes(recipient.publicKey, utf8("same"), "info");
    expect(toHex(first)).not.toBe(toHex(second));
  });
});
