// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Cryptographically secure randomness (WebCrypto `getRandomValues`). */
import { toBase64Url } from "@petitions/sealed-forms/primitives";

export function randomBytes(length: number): Uint8Array {
  const output = new Uint8Array(length);
  crypto.getRandomValues(output);
  return output;
}

export function randomToken(lengthInBytes = 32): string {
  return toBase64Url(randomBytes(lengthInBytes));
}

/** Uniform integer in [minimum, maximum] without modulo bias. */
export function randomInteger(minimum: number, maximum: number): number {
  const range = maximum - minimum + 1;
  if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || range <= 0 || range > 2 ** 32)
    throw new RangeError("invalid range");
  const limit = Math.floor(2 ** 32 / range) * range;
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0]! < limit) return minimum + (buffer[0]! % range);
  }
}
