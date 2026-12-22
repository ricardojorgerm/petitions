// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * SHA-256 (FIPS 180-4) through WebCrypto, and the labelled hash `H(L(x) ‖ …)`.
 */
import { concatLengthPrefixed, copyIntoFreshBuffer, type BytesLike } from "./encoding.ts";

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copyIntoFreshBuffer(data)));
}

/** `H(label ‖ part1 ‖ part2 …)` with length-prefixed concatenation. */
export async function labelledHash(labelValue: string, ...parts: readonly BytesLike[]): Promise<Uint8Array> {
  return sha256(concatLengthPrefixed(labelValue, ...parts));
}

/** HMAC-SHA-256 (RFC 2104) through WebCrypto. */
export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    copyIntoFreshBuffer(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, copyIntoFreshBuffer(data)));
}
