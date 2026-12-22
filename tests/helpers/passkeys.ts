// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Passkeys of every algorithm the site asks for, made with the platform's WebCrypto (Node's ML-DSA included, so the
 * site's own ML-DSA code is checked against another implementation), and the assertions they sign.
 */
import {
  concatBytes,
  copyIntoFreshBuffer,
  fromBase64Url,
  sha256,
  toBase64Url,
  utf8,
  type CborValue,
} from "@petitions/crypto";
import { encodeCbor } from "./cbor.ts";

export const TEST_PASSKEY_ALGORITHMS = [
  "ML-DSA-44",
  "ML-DSA-65",
  "ML-DSA-87",
  "ES384",
  "EdDSA",
  "ES256",
  "RS256",
] as const;
export type TestPasskeyAlgorithm = (typeof TEST_PASSKEY_ALGORITHMS)[number];

export interface TestPasskey {
  /** The COSE key's entries (label, value), to build a damaged copy from. */
  entries: [number, CborValue][];
  coseKey: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

/** Fixed-width r ‖ s as the ASN.1 DER an authenticator sends. */
export function toDer(rawSignature: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array): Uint8Array => {
    let trimmed = bytes;
    while (trimmed.length > 1 && trimmed[0] === 0) trimmed = trimmed.subarray(1);
    if (trimmed[0]! & 0x80) trimmed = concatBytes(Uint8Array.of(0), trimmed);
    return concatBytes(Uint8Array.of(2, trimmed.length), trimmed);
  };
  const half = rawSignature.length / 2;
  const body = concatBytes(integer(rawSignature.subarray(0, half)), integer(rawSignature.subarray(half)));
  return concatBytes(Uint8Array.of(0x30, body.length), body);
}

const COSE_IDS: Record<TestPasskeyAlgorithm, number> = {
  "ML-DSA-44": -48,
  "ML-DSA-65": -49,
  "ML-DSA-87": -50,
  ES384: -35,
  EdDSA: -8,
  ES256: -7,
  RS256: -257,
};

async function keyAndSigner(algorithm: TestPasskeyAlgorithm): Promise<Omit<TestPasskey, "coseKey">> {
  const subtle = crypto.subtle;
  if (algorithm.startsWith("ML-DSA")) {
    const pair = (await subtle.generateKey({ name: algorithm }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = new Uint8Array(await subtle.exportKey("raw-public" as "raw", pair.publicKey));
    return {
      entries: [
        [1, 7],
        [-1, publicKey],
      ],
      sign: async (data) =>
        new Uint8Array(await subtle.sign({ name: algorithm }, pair.privateKey, copyIntoFreshBuffer(data))),
    };
  }
  if (algorithm === "ES384" || algorithm === "ES256") {
    const [curve, namedCurve, hash] = algorithm === "ES384" ? [2, "P-384", "SHA-384"] : [1, "P-256", "SHA-256"];
    const pair = await subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    const half = (raw.length - 1) / 2;
    return {
      entries: [
        [1, 2],
        [-1, curve],
        [-2, raw.slice(1, 1 + half)],
        [-3, raw.slice(1 + half)],
      ],
      sign: async (data) =>
        toDer(new Uint8Array(await subtle.sign({ name: "ECDSA", hash }, pair.privateKey, copyIntoFreshBuffer(data)))),
    };
  }
  if (algorithm === "EdDSA") {
    const pair = (await subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    return {
      entries: [
        [1, 1],
        [-1, 6],
        [-2, new Uint8Array(await subtle.exportKey("raw", pair.publicKey))],
      ],
      sign: async (data) => new Uint8Array(await subtle.sign("Ed25519", pair.privateKey, copyIntoFreshBuffer(data))),
    };
  }
  const parameters = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) };
  const pair = await subtle.generateKey({ ...parameters, hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await subtle.exportKey("jwk", pair.publicKey);
  return {
    entries: [
      [1, 3],
      [-1, fromBase64Url(jwk.n!)],
      [-2, fromBase64Url(jwk.e!)],
    ],
    sign: async (data) =>
      new Uint8Array(await subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, copyIntoFreshBuffer(data))),
  };
}

export async function testPasskey(algorithm: TestPasskeyAlgorithm): Promise<TestPasskey> {
  const { entries, sign } = await keyAndSigner(algorithm);
  const withAlgorithm: [number, CborValue][] = [[3, COSE_IDS[algorithm]], ...entries];
  return { entries: withAlgorithm, coseKey: encodeCbor(new Map(withAlgorithm)), sign };
}

/** A `webauthn.get` assertion of `passkey` over `challenge`, user present and verified, made on `origin`. */
export async function testAssertion(passkey: Pick<TestPasskey, "sign">, challenge: Uint8Array, origin: string) {
  const rpId = new URL(origin).hostname;
  const authenticatorData = concatBytes(await sha256(utf8(rpId)), Uint8Array.of(0x05), new Uint8Array(4));
  const clientDataJSON = utf8(JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(challenge), origin }));
  const signature = await passkey.sign(concatBytes(authenticatorData, await sha256(clientDataJSON)));
  return {
    authenticatorData: toBase64Url(authenticatorData),
    clientDataJSON: toBase64Url(clientDataJSON),
    signature: toBase64Url(signature),
  };
}

/** A `webauthn.create` answer registering `coseKey` over `challenge` on `origin`, with no attestation. */
export async function testRegistration(coseKey: Uint8Array, challenge: Uint8Array, origin: string) {
  const id = crypto.getRandomValues(new Uint8Array(16));
  const authenticatorData = concatBytes(
    await sha256(utf8(new URL(origin).hostname)),
    Uint8Array.of(0x45), // user present, user verified, attested credential data
    new Uint8Array(4 + 16),
    Uint8Array.of(0, id.length),
    id,
    coseKey,
  );
  const attestationObject = encodeCbor(
    new Map<string, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authenticatorData],
    ]),
  );
  const clientDataJSON = utf8(JSON.stringify({ type: "webauthn.create", challenge: toBase64Url(challenge), origin }));
  return {
    id: toBase64Url(id),
    rawId: toBase64Url(id),
    type: "public-key",
    response: { clientDataJSON: toBase64Url(clientDataJSON), attestationObject: toBase64Url(attestationObject) },
    clientExtensionResults: {},
  };
}
