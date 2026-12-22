// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Recovery code: 128 random bits shown as RFC 4648 Base32 in groups of four (`ABCD-EFGH-…`). It has full entropy, so
 * HKDF-SHA-256 (RFC 5869) turns it into a wrapping key and no slow KDF is needed.
 */
import { asSecret, type Secret } from "@petitions/sealed-forms/primitives";
import { deriveLayeredKeyPair, signLayered, verifyLayered, type LayeredKeyPair } from "../primitives/layered-keys.ts";
import { hkdfSha256 } from "../primitives/kdf.ts";
import { wrapAccountMasterKey } from "./keyring.ts";
import { LABELS, layeredSeedLabels } from "./labels.ts";
import { randomBytes } from "../primitives/random.ts";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CODE_BYTES = 16;
const CODE_CHARACTERS = 26; // ceil(128 / 5)

export function encodeBase32(bytes: Uint8Array): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(buffer >> bits) & 31]!;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31]!;
  return output;
}

/** The bytes of a Base32 text without padding; throws on a character outside the alphabet. */
export function decodeBase32(text: string): Uint8Array {
  const output: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value < 0) throw new TypeError("invalid Base32 character");
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(output);
}

export function generateRecoveryCode(): Secret<string> {
  return asSecret(formatRecoveryCode(randomBytes(CODE_BYTES)));
}

/** The code's text; throws unless `bytes` is 16 long. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  if (bytes.length !== CODE_BYTES) throw new RangeError("recovery code must be 16 bytes");
  return encodeBase32(bytes).replace(/(.{4})(?=.)/g, "$1-");
}

/**
 * Accepts the code with any spacing, dashes and case; maps the commonly
 * confused digits 0, 1 and 8 to O, I and B, which Base32 does not use.
 */
export function parseRecoveryCode(input: string): Secret<Uint8Array> | undefined {
  const cleaned = input.toUpperCase().replace(/[\s-]/g, "").replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B");
  if (cleaned.length !== CODE_CHARACTERS || !/^[A-Z2-7]+$/.test(cleaned)) return undefined;
  const bytes = decodeBase32(cleaned);
  if (bytes.length !== CODE_BYTES || formatRecoveryCode(bytes).replace(/-/g, "") !== cleaned) return undefined;
  return asSecret(bytes);
}

/** Wrapping key for the AMK: HKDF(ikm = code bits, salt = accountId, info = L(recovery)). */
export async function recoveryWrappingKey(codeBytes: Uint8Array, accountId: string): Promise<Secret<Uint8Array>> {
  return asSecret(await hkdfSha256(codeBytes, accountId, LABELS.recovery));
}

/** The recovery wrap: the AMK wrapped under the code's wrapping key, which is wiped once used. */
export async function wrapForRecovery(codeBytes: Uint8Array, amk: Uint8Array, accountId: string): Promise<Uint8Array> {
  const wrappingKey = await recoveryWrappingKey(codeBytes, accountId);
  try {
    return await wrapAccountMasterKey(wrappingKey, amk, accountId, { kind: "recovery" });
  } finally {
    wrappingKey.fill(0);
  }
}

/**
 * Recovery sign-in key: a layered account key (layered-keys.ts) derived from the code (HKDF salt = L(recovery-auth),
 * info = L(recovery-auth-<part>)). The server stores only the public key and verifies a signature over a fresh nonce,
 * so it never sees the code.
 */
export function recoveryAuthKeyPair(codeBytes: Uint8Array): Promise<LayeredKeyPair> {
  return deriveLayeredKeyPair(codeBytes, LABELS.recoveryAuth, layeredSeedLabels("recovery-auth"));
}

export function signRecoveryChallenge(keys: LayeredKeyPair, nonce: Uint8Array): Promise<Uint8Array> {
  return signLayered(keys, LABELS.recoveryAuth, nonce);
}

export function verifyRecoveryChallenge(
  publicKey: Uint8Array,
  nonce: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  return verifyLayered(publicKey, LABELS.recoveryAuth, nonce, signature);
}
