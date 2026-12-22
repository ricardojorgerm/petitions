// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  concatBytes,
  fromBase64Url,
  sha256,
  copyIntoFreshBuffer,
  toBase64Url,
  utf8,
  type CborValue,
} from "../src/index.ts";
import {
  derToRawEcdsa,
  verifyCoseSignature,
  verifyRecordedAssertion,
  relyingPartyCandidates,
} from "../src/primitives/webauthn-verify.ts";
import { encodeCbor } from "@petitions/test-helpers/cbor";
import { testAssertion, testPasskey, toDer } from "@petitions/test-helpers/passkeys";

const origin = "https://peticoes.example";
const rpId = "peticoes.example";

async function makeAssertion(
  sign: (data: Uint8Array) => Promise<Uint8Array>,
  challenge: Uint8Array,
  flags = 0x05,
  more: Record<string, unknown> = {},
) {
  const authenticatorData = concatBytes(await sha256(utf8(rpId)), Uint8Array.of(flags), new Uint8Array(4));
  const clientDataJSON = utf8(
    JSON.stringify({
      type: "webauthn.get",
      challenge: toBase64Url(challenge),
      origin,
      ...more,
    }),
  );
  const signature = await sign(concatBytes(authenticatorData, await sha256(clientDataJSON)));
  return {
    authenticatorData: toBase64Url(authenticatorData),
    clientDataJSON: toBase64Url(clientDataJSON),
    signature: toBase64Url(signature),
  };
}

describe("WebAuthn assertion verification", () => {
  it("ES256", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const coseKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, raw.slice(1, 33)],
        [-3, raw.slice(33)],
      ]),
    );
    const challenge = new Uint8Array(32).fill(4);
    const evidence = await makeAssertion(async (data) => {
      const rawSignature = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, copyIntoFreshBuffer(data)),
      );
      return toDer(rawSignature);
    }, challenge);
    const expected = {
      challenge,
      coseCredentialPublicKey: coseKey,
    };
    expect(await verifyRecordedAssertion(evidence, expected)).toBe(true);
    expect(
      await verifyRecordedAssertion(evidence, {
        ...expected,
        challenge: new Uint8Array(32),
      }),
    ).toBe(false);
    expect(await verifyRecordedAssertion({ ...evidence, signature: "AAAA" }, expected)).toBe(false);
  });

  it("ES384, and an ECDSA key whose curve is not its algorithm's", async () => {
    const coseKeyOf = async (namedCurve: string, algorithm: number, crv: number) => {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign", "verify"]);
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const half = (raw.length - 1) / 2;
      const coseKey = encodeCbor(
        new Map<number, CborValue>([
          [1, 2],
          [3, algorithm],
          [-1, crv],
          [-2, raw.slice(1, 1 + half)],
          [-3, raw.slice(1 + half)],
        ]),
      );
      return { pair, coseKey };
    };
    const challenge = new Uint8Array(32).fill(5);
    const signWith = (privateKey: CryptoKey, hash: string) => async (data: Uint8Array) =>
      toDer(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash }, privateKey, copyIntoFreshBuffer(data))));
    const es384 = await coseKeyOf("P-384", -35, 2);
    const evidence = await makeAssertion(signWith(es384.pair.privateKey, "SHA-384"), challenge);
    const expected = { challenge, coseCredentialPublicKey: es384.coseKey };
    expect(await verifyRecordedAssertion(evidence, expected)).toBe(true);
    expect(await verifyRecordedAssertion(evidence, { ...expected, challenge: new Uint8Array(32) })).toBe(false);
    // A P-384 key that says ES256, and a P-256 key that says ES384, sign nothing.
    for (const [namedCurve, algorithm, crv, hash] of [
      ["P-384", -7, 2, "SHA-384"],
      ["P-256", -35, 1, "SHA-256"],
    ] as const) {
      const mislabelled = await coseKeyOf(namedCurve, algorithm, crv);
      const signed = await makeAssertion(signWith(mislabelled.pair.privateKey, hash), challenge);
      expect(await verifyRecordedAssertion(signed, { ...expected, coseCredentialPublicKey: mislabelled.coseKey })).toBe(
        false,
      );
    }
  });

  it("refuses a key that lacks a coordinate or has one of the wrong size, curve or kind", async () => {
    const data = new Uint8Array(8);
    const signature = new Uint8Array(64);
    const coordinate = (bytes: number) => new Uint8Array(bytes);
    const keys = [
      new Map<string | number, number | Uint8Array>([
        [1, 1],
        [3, -8],
        [-1, 6],
      ]),
      new Map<string | number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, coordinate(31)],
        [-3, coordinate(32)],
      ]),
      new Map<string | number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 2],
        [-2, coordinate(32)],
        [-3, coordinate(32)],
      ]),
      new Map<string | number, number | Uint8Array>([
        [1, 3],
        [3, -257],
        [-1, 5],
        [-2, coordinate(3)],
      ]),
      new Map<string | number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, coordinate(32)],
        [-3, coordinate(31)],
      ]),
    ];
    for (const key of keys) expect(await verifyCoseSignature(encodeCbor(key), data, signature)).toBe(false);
  });

  it("ML-DSA-44, -65 and -87, each refusing another key's or a changed signature and a key not of its kind", async () => {
    const challenge = new Uint8Array(32).fill(6);
    for (const name of ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"] as const) {
      const passkey = await testPasskey(name);
      const evidence = await testAssertion(passkey, challenge, origin);
      const expected = { challenge, coseCredentialPublicKey: passkey.coseKey };
      expect(await verifyRecordedAssertion(evidence, expected)).toBe(true);
      const other = await testPasskey(name);
      expect(await verifyRecordedAssertion(evidence, { ...expected, coseCredentialPublicKey: other.coseKey })).toBe(
        false,
      );
      const signature = fromBase64Url(evidence.signature);
      signature[100]! ^= 1;
      expect(await verifyRecordedAssertion({ ...evidence, signature: toBase64Url(signature) }, expected)).toBe(false);
      // Another kind of key, a shorter public key, and the key named as another parameter set.
      for (const [label, value] of [
        [1, 2],
        [-1, (passkey.entries[2]![1] as Uint8Array).subarray(1)],
        [3, name === "ML-DSA-44" ? -49 : -48],
      ] as const) {
        const changed = encodeCbor(new Map([...passkey.entries, [label, value]]));
        expect(await verifyRecordedAssertion(evidence, { ...expected, coseCredentialPublicKey: changed })).toBe(false);
      }
    }
  });

  it("Ed25519, RS256 and rejected cases", async () => {
    const secret = ed25519.utils.randomSecretKey();
    const coseKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, ed25519.getPublicKey(secret)],
      ]),
    );
    const challenge = new Uint8Array(32).fill(9);
    const evidence = await makeAssertion(async (data) => ed25519.sign(data, secret), challenge);
    expect(
      await verifyRecordedAssertion(evidence, {
        challenge,
        coseCredentialPublicKey: coseKey,
      }),
    ).toBe(true);
    // Approved inside another site's frame: the same key and challenge, and still no.
    const expectations = { challenge, coseCredentialPublicKey: coseKey };
    const sign = async (data: Uint8Array) => ed25519.sign(data, secret);
    const framed = await makeAssertion(sign, challenge, 0x05, { crossOrigin: true });
    expect(await verifyRecordedAssertion(framed, expectations)).toBe(false);
    const topLevel = await makeAssertion(sign, challenge, 0x05, { crossOrigin: false });
    expect(await verifyRecordedAssertion(topLevel, expectations)).toBe(true);
    const notVerified = await makeAssertion(async (data) => ed25519.sign(data, secret), challenge, 0x01);
    expect(
      await verifyRecordedAssertion(notVerified, {
        challenge,
        coseCredentialPublicKey: coseKey,
      }),
    ).toBe(false);
    const short = {
      ...evidence,
      authenticatorData: toBase64Url(new Uint8Array(10)),
    };
    expect(
      await verifyRecordedAssertion(short, {
        challenge,
        coseCredentialPublicKey: coseKey,
      }),
    ).toBe(false);
    const wrongType = {
      ...evidence,
      clientDataJSON: toBase64Url(utf8(JSON.stringify({ type: "webauthn.create" }))),
    };
    expect(
      await verifyRecordedAssertion(wrongType, {
        challenge,
        coseCredentialPublicKey: coseKey,
      }),
    ).toBe(false);

    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: Uint8Array.of(1, 0, 1),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", rsa.publicKey);
    const rsaKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, fromBase64Url(jwk.n!)],
        [-2, fromBase64Url(jwk.e!)],
      ]),
    );
    const data = utf8("data");
    const rsaSignature = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, copyIntoFreshBuffer(data)),
    );
    expect(await verifyCoseSignature(rsaKey, data, rsaSignature)).toBe(true);

    expect(await verifyCoseSignature(encodeCbor(1), data, rsaSignature)).toBe(false);
    expect(await verifyCoseSignature(encodeCbor(new Map([[3, -999]])), data, rsaSignature)).toBe(false);
    expect(await verifyCoseSignature(encodeCbor(new Map([[3, -8]])), data, rsaSignature)).toBe(false);
    expect(await verifyCoseSignature(encodeCbor(new Map([[3, -7]])), data, rsaSignature)).toBe(false);
    expect(await verifyCoseSignature(encodeCbor(new Map([[3, -257]])), data, rsaSignature)).toBe(false);

    // A key is read only as the kind it says it is, and a short RSA key signs for nobody.
    const asKind = (kind: number) =>
      encodeCbor(
        new Map<number, CborValue>([
          [1, kind],
          [3, -257],
          [-1, fromBase64Url(jwk.n!)],
          [-2, fromBase64Url(jwk.e!)],
        ]),
      );
    expect(await verifyCoseSignature(asKind(2), data, rsaSignature)).toBe(false);
    const weak = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 1024, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const weakJwk = await crypto.subtle.exportKey("jwk", weak.publicKey);
    const weakKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, fromBase64Url(weakJwk.n!)],
        [-2, fromBase64Url(weakJwk.e!)],
      ]),
    );
    const weakSignature = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", weak.privateKey, copyIntoFreshBuffer(data)),
    );
    expect(await verifyCoseSignature(weakKey, data, weakSignature)).toBe(false);
    // Zero bytes in front make the same short key look 2048 bits long; the platform would still import it.
    const padded = new Uint8Array(256);
    padded.set(fromBase64Url(weakJwk.n!), 128);
    const paddedKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, padded],
        [-2, fromBase64Url(weakJwk.e!)],
      ]),
    );
    expect(await verifyCoseSignature(paddedKey, data, weakSignature)).toBe(false);
    // A 2047-bit modulus fills 256 bytes with the top bit clear: its length in bits, not bytes, is what counts.
    const unfilled = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2047, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const unfilledJwk = await crypto.subtle.exportKey("jwk", unfilled.publicKey);
    const unfilledModulus = fromBase64Url(unfilledJwk.n!);
    expect([unfilledModulus.length, unfilledModulus[0]! < 0x80]).toEqual([256, true]);
    const unfilledKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, unfilledModulus],
        [-2, fromBase64Url(unfilledJwk.e!)],
      ]),
    );
    const unfilledSignature = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", unfilled.privateKey, copyIntoFreshBuffer(data)),
    );
    expect(await verifyCoseSignature(unfilledKey, data, unfilledSignature)).toBe(false);
    const emptyModulus = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, new Uint8Array()],
        [-2, fromBase64Url(unfilledJwk.e!)],
      ]),
    );
    expect(await verifyCoseSignature(emptyModulus, data, unfilledSignature)).toBe(false);
    const withoutCurve = encodeCbor(
      new Map<number, CborValue>([
        [1, 1],
        [3, -8],
        [-2, ed25519.getPublicKey(secret)],
      ]),
    );
    expect(await verifyCoseSignature(withoutCurve, data, ed25519.sign(data, secret))).toBe(false);
  });

  it("refuses degenerate keys: split P-256 coordinates, weak or oversized RSA, small-order Ed25519", async () => {
    const data = utf8("data");
    const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", ec.publicKey));
    const ecSignature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ec.privateKey, copyIntoFreshBuffer(data)),
    );
    const ecDer = toDer(ecSignature);
    const ecKey = (x: Uint8Array, y: Uint8Array) =>
      encodeCbor(
        new Map<number, CborValue>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, x],
          [-3, y],
        ]),
      );
    expect(await verifyCoseSignature(ecKey(raw.slice(1, 33), raw.slice(33)), data, ecDer)).toBe(true);
    // The same 64 bytes cut in another place: one point, two encodings.
    expect(await verifyCoseSignature(ecKey(raw.slice(1, 32), raw.slice(32)), data, ecDer)).toBe(false);

    const rsaKey = (modulus: Uint8Array, exponent: Uint8Array) =>
      encodeCbor(
        new Map<number, CborValue>([
          [1, 3],
          [3, -257],
          [-1, modulus],
          [-2, exponent],
        ]),
      );
    const rsaPair = async (modulusLength: number, publicExponent: Uint8Array<ArrayBuffer>) => {
      const pair = await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength, publicExponent, hash: "SHA-256" },
        true,
        ["sign", "verify"],
      );
      const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const signature = new Uint8Array(
        await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, copyIntoFreshBuffer(data)),
      );
      return { modulus: fromBase64Url(jwk.n!), exponent: fromBase64Url(jwk.e!), signature };
    };
    const genuine = await rsaPair(2048, Uint8Array.of(1, 0, 1));
    expect(await verifyCoseSignature(rsaKey(genuine.modulus, genuine.exponent), data, genuine.signature)).toBe(true);
    // e = 1: the padded digest itself is a signature anyone can write.
    const digestInfo = Uint8Array.of(
      0x30,
      0x31,
      0x30,
      0x0d,
      0x06,
      0x09,
      0x60,
      0x86,
      0x48,
      0x01,
      0x65,
      0x03,
      0x04,
      0x02,
    );
    const digest = concatBytes(digestInfo, Uint8Array.of(0x01, 0x05, 0x00, 0x04, 0x20), await sha256(data));
    const forged = concatBytes(
      Uint8Array.of(0, 1),
      new Uint8Array(256 - 3 - digest.length).fill(0xff),
      Uint8Array.of(0),
      digest,
    );
    expect(await verifyCoseSignature(rsaKey(genuine.modulus, Uint8Array.of(1)), data, forged)).toBe(false);
    // The exponent in its shortest form, odd, and at most four bytes; the modulus at most 4096 bits.
    expect(await verifyCoseSignature(rsaKey(genuine.modulus, Uint8Array.of(0, 1, 0, 1)), data, genuine.signature)).toBe(
      false,
    );
    expect(await verifyCoseSignature(rsaKey(genuine.modulus, Uint8Array.of(1, 0, 0)), data, genuine.signature)).toBe(
      false,
    );
    expect(await verifyCoseSignature(rsaKey(genuine.modulus, new Uint8Array()), data, genuine.signature)).toBe(false);
    expect(
      await verifyCoseSignature(rsaKey(genuine.modulus, Uint8Array.of(1, 0, 0, 0, 1)), data, genuine.signature),
    ).toBe(false);
    const huge = await rsaPair(4160, Uint8Array.of(1, 0, 1));
    expect(await verifyCoseSignature(rsaKey(huge.modulus, huge.exponent), data, huge.signature)).toBe(false);

    // The identity point is a public key for which (identity, 0) signs every message.
    const identity = concatBytes(Uint8Array.of(1), new Uint8Array(31));
    const edKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, identity],
      ]),
    );
    expect(await verifyCoseSignature(edKey, data, concatBytes(identity, new Uint8Array(32)))).toBe(false);
  }, 30_000);

  it("DER conversion", () => {
    const padded = concatBytes(
      Uint8Array.of(0x30, 70, 2, 33, 0),
      new Uint8Array(32).fill(0x81),
      Uint8Array.of(2, 33, 0),
      new Uint8Array(32).fill(0x82),
    );
    expect(derToRawEcdsa(padded, 32)).toEqual(
      concatBytes(new Uint8Array(32).fill(0x81), new Uint8Array(32).fill(0x82)),
    );
    for (const malformed of [
      padded.subarray(0, -1),
      concatBytes(padded, Uint8Array.of(0)),
      Uint8Array.of(0x30, 6, 2, 1, 0x80, 2, 1, 1),
      Uint8Array.of(0x30, 7, 2, 2, 0, 1, 2, 1, 1),
      Uint8Array.of(0x30, 6, 2, 0, 2, 2, 1, 1),
      Uint8Array.of(0x30, 8, 2, 1, 1, 2, 1, 1, 0, 0),
    ])
      expect(() => derToRawEcdsa(malformed, 32)).toThrow();
    expect(() => derToRawEcdsa(padded, 0)).toThrow();
    expect(() => derToRawEcdsa(Uint8Array.of(1), 32)).toThrow();
    expect(() => derToRawEcdsa(Uint8Array.of(0x30, 3, 5, 1, 1), 32)).toThrow();
    expect(() => derToRawEcdsa(concatBytes(Uint8Array.of(0x30, 36, 2, 34), new Uint8Array(34).fill(1)), 32)).toThrow();
  });
});

describe("assertions stored as evidence", () => {
  async function ed(rp: string, at: string, challenge: Uint8Array) {
    const secret = ed25519.utils.randomSecretKey();
    const coseKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, ed25519.getPublicKey(secret)],
      ]),
    );
    const authenticatorData = concatBytes(await sha256(utf8(rp)), Uint8Array.of(0x05), new Uint8Array(4));
    const clientDataJSON = utf8(
      JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(challenge), origin: at }),
    );
    const evidence = {
      authenticatorData: toBase64Url(authenticatorData),
      clientDataJSON: toBase64Url(clientDataJSON),
      signature: toBase64Url(ed25519.sign(concatBytes(authenticatorData, await sha256(clientDataJSON)), secret)),
    };
    return { evidence, expected: { challenge, coseCredentialPublicKey: coseKey } };
  }

  it("verifies against the recorded origin, whatever the site is served from now", async () => {
    const challenge = new Uint8Array(32).fill(9);
    for (const [rp, at] of [
      ["localhost", "http://localhost:3000"],
      ["peticoes.example", "https://peticoes.example"],
      ["peticoes.example", "https://www.peticoes.example"],
    ] as const) {
      const { evidence, expected } = await ed(rp, at, challenge);
      expect(await verifyRecordedAssertion(evidence, expected)).toBe(true);
    }
  });

  it("still binds the challenge and the key", async () => {
    const { evidence, expected } = await ed("localhost", "http://localhost:3000", new Uint8Array(32).fill(1));
    expect(await verifyRecordedAssertion(evidence, { ...expected, challenge: new Uint8Array(32) })).toBe(false);
    const other = await ed("localhost", "http://localhost:3000", new Uint8Array(32).fill(1));
    expect(
      await verifyRecordedAssertion(evidence, {
        ...expected,
        coseCredentialPublicKey: other.expected.coseCredentialPublicKey,
      }),
    ).toBe(false);
    expect(await verifyRecordedAssertion({ ...evidence, signature: "AAAA" }, expected)).toBe(false);
  });

  it("refuses a relying-party id that is not the recorded hostname or a parent of it, and unusable origins", async () => {
    const challenge = new Uint8Array(32).fill(2);
    const wrongRp = await ed("evil.example", "https://peticoes.example", challenge);
    expect(await verifyRecordedAssertion(wrongRp.evidence, wrongRp.expected)).toBe(false);
    const ip = await ed("127.0.0.1", "http://127.0.0.1:3000", challenge);
    expect(await verifyRecordedAssertion(ip.evidence, ip.expected)).toBe(false);
    const path = await ed("localhost", "http://localhost:3000/x", challenge);
    expect(await verifyRecordedAssertion(path.evidence, path.expected)).toBe(false);
  });

  it("refuses malformed evidence, a missing origin and truncated authenticator data", async () => {
    const { evidence, expected } = await ed("localhost", "http://localhost:3000", new Uint8Array(32));
    const noOrigin = { type: "webauthn.get", challenge: toBase64Url(expected.challenge) };
    for (const invalid of [
      { ...evidence, clientDataJSON: toBase64Url(utf8(JSON.stringify(noOrigin))) },
      { ...evidence, clientDataJSON: toBase64Url(utf8("{")) },
      { ...evidence, authenticatorData: toBase64Url(new Uint8Array(10)) },
    ])
      expect(await verifyRecordedAssertion(invalid, expected)).toBe(false);
  });

  it("derives relying-party candidates", () => {
    expect(relyingPartyCandidates("https://a.b.example.pt")).toEqual(["a.b.example.pt", "b.example.pt", "example.pt"]);
    expect(relyingPartyCandidates("http://localhost:3000")).toEqual(["localhost"]);
    expect(relyingPartyCandidates("ftp://x.example")).toEqual([]);
    expect(relyingPartyCandidates("not a URL")).toEqual([]);
    expect(relyingPartyCandidates("http://[::1]:3000")).toEqual([]);
  });
});
