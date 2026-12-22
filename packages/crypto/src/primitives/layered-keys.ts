// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Layered signing keys: a suite of signature algorithms side by side, each part derived from the same secret under its
 * own label, and every part's signature required, so a forgery needs every part broken. A public key begins with its
 * suite's descriptor (a format version byte and a suite byte, as sealed keys and records do), then the parts' keys; a
 * signature is the parts' signatures. Each part signs `H(label ‖ H(public key) ‖ message)`, so no part can be stripped
 * or paired with another key's part. The keyring write and the recovery sign-in use it.
 */
import { p384 } from "@noble/curves/nist.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  asSecret,
  bytesEqual,
  concatBytes,
  labelledHash,
  sha256,
  type Secret,
} from "@petitions/sealed-forms/primitives";
import { hkdfSha256 } from "./kdf.ts";

interface SignaturePart {
  /** The algorithm's name, which its seed label carries. */
  name: string;
  seedBytes: number;
  publicKeyBytes: number;
  secretKeyBytes: number;
  signatureBytes: number;
  keygen(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
  sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}

/**
 * ECDSA P-384 with SHA-384: deterministic (RFC 6979), a compressed key and a compact signature; a high-S signature is
 * refused, so none can be altered into another valid one. The 72-byte seed becomes the secret scalar by the library's
 * `mapHashToField`, a reduction too wide to bias it.
 */
const ES384: SignaturePart = {
  name: "es384",
  seedBytes: p384.lengths.seed!,
  publicKeyBytes: p384.lengths.publicKey!,
  secretKeyBytes: p384.lengths.secretKey!,
  signatureBytes: p384.lengths.signature!,
  keygen: (seed) => p384.keygen(seed),
  sign: (message, secretKey) => p384.sign(message, secretKey, { lowS: true, extraEntropy: false }),
  verify: (signature, message, publicKey) => p384.verify(signature, message, publicKey, { lowS: true }),
};

const ML_DSA_44: SignaturePart = {
  name: "ml-dsa-44",
  seedBytes: ml_dsa44.lengths.seed!,
  publicKeyBytes: ml_dsa44.lengths.publicKey!,
  secretKeyBytes: ml_dsa44.lengths.secretKey!,
  signatureBytes: ml_dsa44.lengths.signature!,
  keygen: (seed) => ml_dsa44.keygen(seed),
  sign: (message, secretKey) => ml_dsa44.sign(message, secretKey),
  verify: (signature, message, publicKey) => ml_dsa44.verify(signature, message, publicKey),
};

interface LayeredSuite {
  descriptor: Uint8Array;
  parts: readonly SignaturePart[];
}

type Size = "publicKeyBytes" | "secretKeyBytes" | "signatureBytes";

const sum = (parts: readonly SignaturePart[], size: Size) => parts.reduce((total, part) => total + part[size], 0);

const publicKeyLength = (suite: LayeredSuite) => suite.descriptor.length + sum(suite.parts, "publicKeyBytes");

/** Format version 1, suite 1: ES384 and ML-DSA-44. */
const ES384_ML_DSA_44: LayeredSuite = { descriptor: Uint8Array.of(1, 1), parts: [ES384, ML_DSA_44] };

/** The suites a key can name. */
const SUITES: readonly LayeredSuite[] = [ES384_ML_DSA_44];

/** The suite new keys are made in. */
const CURRENT_SUITE = ES384_ML_DSA_44;

/** The largest account public key and signature of any suite, in bytes: the bounds requests and storage hold them to. */
export const LAYERED_KEY_LIMITS = {
  publicKeyBytes: Math.max(...SUITES.map(publicKeyLength)),
  signatureBytes: Math.max(...SUITES.map((suite) => sum(suite.parts, "signatureBytes"))),
};

export interface LayeredKeyPair {
  publicKey: Uint8Array;
  /** The parts' secret keys, concatenated. */
  privateKey: Secret<Uint8Array>;
}

/** The suite `publicKey` names by its descriptor, if its length is that suite's. */
const suiteOf = (publicKey: Uint8Array) =>
  SUITES.find(
    (suite) =>
      bytesEqual(publicKey.subarray(0, suite.descriptor.length), suite.descriptor) &&
      publicKey.length === publicKeyLength(suite),
  );

/** Splits `bytes` into one piece per part, of that part's `size`. */
function split(bytes: Uint8Array, parts: readonly SignaturePart[], size: Size): Uint8Array[] {
  let offset = 0;
  return parts.map((part) => bytes.subarray(offset, (offset += part[size])));
}

/** A key pair of the current suite: each part's seed is HKDF(secret, salt, `seedLabel(part's name)`). */
export async function deriveLayeredKeyPair(
  secret: Uint8Array,
  salt: string,
  seedLabel: (part: string) => string,
): Promise<LayeredKeyPair> {
  const pairs = [];
  for (const part of CURRENT_SUITE.parts) {
    const seed = await hkdfSha256(secret, salt, seedLabel(part.name), part.seedBytes);
    pairs.push(part.keygen(seed));
    seed.fill(0);
  }
  const privateKey = concatBytes(...pairs.map((pair) => pair.secretKey));
  for (const pair of pairs) pair.secretKey.fill(0);
  const publicKey = concatBytes(CURRENT_SUITE.descriptor, ...pairs.map((pair) => pair.publicKey));
  return { publicKey, privateKey: asSecret(privateKey) };
}

const signedMessage = async (label: string, publicKey: Uint8Array, message: Uint8Array) =>
  labelledHash(label, await sha256(publicKey), message);

/** The concatenated signatures of every part of `keys`; throws for a public key that names no known suite. */
export async function signLayered(keys: LayeredKeyPair, label: string, message: Uint8Array): Promise<Uint8Array> {
  const suite = suiteOf(keys.publicKey);
  if (!suite) throw new RangeError("unknown account key suite");
  const digest = await signedMessage(label, keys.publicKey, message);
  const secretKeys = split(keys.privateKey, suite.parts, "secretKeyBytes");
  return concatBytes(...suite.parts.map((part, index) => part.sign(digest, secretKeys[index]!)));
}

/** Every part's signature must verify under its own part of the key; a signature of another suite's size fails. */
export async function verifyLayered(
  publicKey: Uint8Array,
  label: string,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const suite = suiteOf(publicKey);
  if (!suite || signature.length !== sum(suite.parts, "signatureBytes")) return false;
  const digest = await signedMessage(label, publicKey, message);
  const publicKeys = split(publicKey.subarray(suite.descriptor.length), suite.parts, "publicKeyBytes");
  const signatures = split(signature, suite.parts, "signatureBytes");
  return suite.parts.every((part, index) => part.verify(signatures[index]!, digest, publicKeys[index]!));
}
