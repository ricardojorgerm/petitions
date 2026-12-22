// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Stand-alone WebAuthn assertion verification (W3C WebAuthn Level 2 §7.2) for the browser, the monitor and the
 * archive check; the server uses @simplewebauthn/server for its own checks.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import type { CreatorVerifier } from "@petitions/sealed-forms/signed";
import { loadMlDsaVerifier } from "#ml-dsa-verifier";
import { decodeCbor } from "./cbor.ts";
import { COSE_AKP, COSE_EC2, COSE_OKP, passkeyAlgorithm } from "./passkey-algorithms.ts";
import {
  bytesEqual,
  concatBytes,
  copyIntoFreshBuffer,
  fromBase64Url,
  fromUtf8,
  sha256,
  toBase64Url,
  utf8,
} from "@petitions/sealed-forms/primitives";

export interface AssertionEvidence {
  authenticatorData: string; // base64url
  clientDataJSON: string; // base64url
  signature: string; // base64url
}

/** What a stored assertion is checked against: the challenge and key only; origin and rpId come from the evidence. */
export interface RecordedAssertionExpectations {
  challenge: Uint8Array;
  coseCredentialPublicKey: Uint8Array;
}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

/**
 * Checks an assertion stored as evidence (a publication's, a moderation decision's) without reference to where the
 * site is served today. It holds when the holder of `coseCredentialPublicKey` signed this challenge (a
 * `webauthn.get` assertion, user present and verified, not cross-origin) and the signed origin and relying-party
 * id agree (`relyingPartyCandidates`). The origin is not compared with the site's own origins: the trust is in the
 * key the caller supplies, so moving the site to another domain does not change whether old evidence verifies.
 */
export async function verifyRecordedAssertion(
  evidence: AssertionEvidence,
  expected: RecordedAssertionExpectations,
): Promise<boolean> {
  try {
    const clientDataBytes = fromBase64Url(evidence.clientDataJSON);
    const clientData = JSON.parse(fromUtf8(clientDataBytes)) as {
      type?: unknown;
      challenge?: unknown;
      origin?: unknown;
      crossOrigin?: unknown;
    };
    if (clientData.type !== "webauthn.get") return false;
    // Made inside another site's frame: the user saw that site, not this one, when approving.
    if (clientData.crossOrigin === true) return false;
    if (clientData.challenge !== toBase64Url(expected.challenge)) return false;
    if (typeof clientData.origin !== "string") return false;
    const authenticatorData = fromBase64Url(evidence.authenticatorData);
    if (authenticatorData.length < 37) return false;
    const recordedIdHash = authenticatorData.subarray(0, 32);
    const idHashes = await Promise.all(relyingPartyCandidates(clientData.origin).map((rpId) => sha256(utf8(rpId))));
    if (!idHashes.some((idHash) => bytesEqual(recordedIdHash, idHash))) return false;
    const flags = authenticatorData[32]!;
    if ((flags & FLAG_USER_PRESENT) === 0 || (flags & FLAG_USER_VERIFIED) === 0) return false;
    const signedData = concatBytes(authenticatorData, await sha256(clientDataBytes));
    return await verifyCoseSignature(expected.coseCredentialPublicKey, signedData, fromBase64Url(evidence.signature));
  } catch {
    return false;
  }
}

/**
 * The relying-party ids a recorded assertion's id hash is compared with: the origin's hostname and each parent domain
 * of at least two labels (a single-label host such as `localhost` is only itself), none for an IP address. A
 * hostname-suffix rule only: no public-suffix list (`co.uk` is a candidate) and no secure-context requirement.
 */
export function relyingPartyCandidates(origin: string): string[] {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return [];
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== origin) return [];
  const host = url.hostname;
  if (/^[\d.]+$/.test(host) || host.includes(":")) return [];
  const labels = host.split(".");
  if (labels.length === 1) return [host];
  const candidates: string[] = [];
  for (let start = 0; start <= labels.length - 2; start++) candidates.push(labels.slice(start).join("."));
  return candidates;
}

/**
 * The author's passkey as a form's creator verifier: an assertion recorded as evidence, checked against the
 * key the petition document names, on the origin recorded in it (see `verifyRecordedAssertion`).
 */
export const createRecordedPasskeyVerifier =
  (coseCredentialPublicKey: Uint8Array): CreatorVerifier<AssertionEvidence> =>
  (challenge, evidence) =>
    verifyRecordedAssertion(evidence, { challenge, coseCredentialPublicKey });

const MIN_RSA_MODULUS_BITS = 2048;

/** The bit length of a nonempty unsigned big-endian integer whose first byte is not zero. */
const significantBits = (bytes: Uint8Array): number => (bytes.length - 1) * 8 + (32 - Math.clz32(bytes[0]!));

/** The check of signatures made with one passkey's key. */
export type PasskeySignatureCheck = (data: Uint8Array, signature: Uint8Array) => Promise<boolean>;

/**
 * The signature check for a passkey's COSE public key (RFC 9053, RFC 9964), read only as the kind, curve or parameter
 * set its algorithm names; `undefined` for a key some check of this site refuses, so every key the server registers
 * is one every checker accepts. Throws for bytes that are not a COSE key or an Ed25519 point.
 */
export function passkeySignatureCheck(coseKey: Uint8Array): PasskeySignatureCheck | undefined {
  const key = decodeCbor(coseKey);
  if (!(key instanceof Map)) return undefined;
  const algorithm = passkeyAlgorithm(key.get(3));
  if (!algorithm || key.get(1) !== algorithm.keyType) return undefined;
  const [first, second, third] = [-1, -2, -3].map((label) => key.get(label));
  if (algorithm.keyType === COSE_AKP) {
    if (!(first instanceof Uint8Array) || first.length !== algorithm.publicKeyBytes) return undefined;
    return async (data, signature) =>
      signature.length === algorithm.signatureBytes &&
      (await loadMlDsaVerifier())(algorithm.parameterSet, first, data, signature);
  }
  if (!(second instanceof Uint8Array)) return undefined;
  if (algorithm.keyType === COSE_OKP) {
    // Strict RFC 8032: a canonical encoding of a point that is not of small order.
    if (first !== algorithm.curve || ed25519.Point.fromBytes(second, false).isSmallOrder()) return undefined;
    return async (data, signature) => ed25519.verify(signature, data, second, { zip215: false });
  }
  if (algorithm.keyType === COSE_EC2) {
    const size = algorithm.componentBytes;
    if (first !== algorithm.curve || second.length !== size) return undefined;
    if (!(third instanceof Uint8Array) || third.length !== size) return undefined;
    return async (data, signature) => {
      const publicKey = await crypto.subtle.importKey(
        "raw",
        copyIntoFreshBuffer(concatBytes(Uint8Array.of(4), second, third)),
        { name: "ECDSA", namedCurve: algorithm.namedCurve },
        false,
        ["verify"],
      );
      return crypto.subtle.verify(
        { name: "ECDSA", hash: algorithm.hash },
        publicKey,
        copyIntoFreshBuffer(derToRawEcdsa(signature, size)),
        copyIntoFreshBuffer(data),
      );
    };
  }
  const modulus = first;
  const exponent = second;
  if (!(modulus instanceof Uint8Array)) return undefined;
  // Shorter RSA keys can be factored. Bits are counted from the modulus's top set bit, and a leading zero byte is
  // refused (shortest form, RFC 8230 §4), so padding cannot make a short key look long.
  if (modulus.length === 0 || modulus[0] === 0 || significantBits(modulus) < MIN_RSA_MODULUS_BITS) return undefined;
  // At most 4096 bits; the exponent at most four bytes in shortest form, odd, and at least 3 (e = 1 lets anyone
  // sign): read from its bytes, its first not zero, its last odd, and a single byte above 2.
  if (modulus.length > 512 || exponent.length > 4 || !exponent[0] || !(exponent.at(-1)! & 1)) return undefined;
  if (exponent.length < 2 && exponent[0] < 3) return undefined;
  return async (data, signature) => {
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: toBase64Url(modulus), e: toBase64Url(exponent), alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: algorithm.hash },
      false,
      ["verify"],
    );
    return crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      copyIntoFreshBuffer(signature),
      copyIntoFreshBuffer(data),
    );
  };
}

export async function verifyCoseSignature(
  coseKey: Uint8Array,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const check = passkeySignatureCheck(coseKey);
  return check ? check(data, signature) : false;
}

/** Every malformed signature is refused alike: `verifyRecordedAssertion` answers false for each. */
const malformedDer = () => new TypeError("not a canonical DER ECDSA signature");

/** ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }` → fixed-width r ‖ s (SEC 1 §4.1). */
export function derToRawEcdsa(der: Uint8Array, componentLength: number): Uint8Array {
  if (der[0] !== 0x30) throw malformedDer();
  if (!Number.isSafeInteger(componentLength) || componentLength <= 0) throw malformedDer();
  // ES256 and ES384 use short-form DER lengths; reject indefinite and non-minimal lengths.
  if (der.length < 2 || der[1]! >= 0x80 || der[1] !== der.length - 2) throw malformedDer();
  let offset = 2;
  const readInteger = (): Uint8Array => {
    if (der[offset] !== 0x02) throw malformedDer();
    const length = der[offset + 1]!;
    if (!length || length >= 0x80 || offset + 2 + length > der.length) throw malformedDer();
    let value = der.subarray(offset + 2, offset + 2 + length);
    offset += 2 + length;
    if ((value[0]! & 0x80) !== 0 || (value.length > 1 && value[0] === 0 && (value[1]! & 0x80) === 0))
      throw malformedDer();
    if (value.length > 1 && value[0] === 0) value = value.subarray(1);
    if (value.length > componentLength) throw malformedDer();
    const padded = new Uint8Array(componentLength);
    padded.set(value, componentLength - value.length);
    return padded;
  };
  const result = concatBytes(readInteger(), readInteger());
  if (offset !== der.length) throw malformedDer();
  return result;
}
