// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** HKDF-SHA-256 (RFC 5869) through WebCrypto. */
import { type BytesLike, copyIntoFreshBuffer, toBytes } from "@petitions/sealed-forms/primitives";

export async function hkdfSha256(
  inputKeyMaterial: Uint8Array,
  salt: BytesLike,
  info: BytesLike,
  lengthInBytes = 32,
): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey("raw", copyIntoFreshBuffer(inputKeyMaterial), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: copyIntoFreshBuffer(toBytes(salt)),
      info: copyIntoFreshBuffer(toBytes(info)),
    },
    baseKey,
    lengthInBytes * 8,
  );
  return new Uint8Array(bits);
}
