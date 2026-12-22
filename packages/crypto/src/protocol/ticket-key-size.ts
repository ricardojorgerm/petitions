// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Ticket key sizes, apart from the blind-signature library: a page checking a logged key does not carry it. */
import { copyIntoFreshBuffer } from "@petitions/sealed-forms/primitives";

export const KEY_ALGORITHM = { name: "RSA-PSS", hash: "SHA-384" } as const;

/** The modulus sizes a ticket key may have, smallest first. New keys take the last. */
export const TICKET_KEY_BITS: readonly number[] = [3072];

/** A ticket key's modulus size, as its epoch logs it (`ticketKeyBits`); nothing else of the key is checked. */
export async function ticketKeyBits(spki: Uint8Array): Promise<number> {
  const key = await crypto.subtle.importKey("spki", copyIntoFreshBuffer(spki), KEY_ALGORITHM, false, ["verify"]);
  return (key.algorithm as RsaHashedKeyAlgorithm).modulusLength;
}
