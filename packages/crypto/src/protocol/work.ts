// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The small proof of work in front of the site's contact forms, anonymous writes and publishing: a counter whose scrypt
 * over the server's signed challenge begins with the challenge's number of zero bits. scrypt is memory-hard, so
 * parallel tries cost a harvester memory as well as time; it is pure JavaScript, so it also runs on a plain-http
 * origin.
 */
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { utf8 } from "@petitions/sealed-forms/primitives";

/** Each attempt uses 8 MiB of memory (128 × N × r bytes). */
export const FORM_WORK = { N: 2 ** 13, r: 8, p: 1, dkLen: 32 } as const;

/** The most zero bits a visitor's device works for: the most the site's setting may ask (core's config). */
export const MAX_WORK_BITS = 6;

/**
 * A challenge's fields, only in the one spelling the server writes: the minute it was issued, the bits it asks for, a
 * 12-byte salt and a 32-byte MAC in canonical base64url (spare bits zero, so one MAC has one spelling).
 */
export function parseWork(
  challenge: string,
): { minute: number; bits: number; issued: string; mac: string } | undefined {
  const [, minute, bits, salt, mac] =
    /^([1-9]\d{0,11})\.(\d)\.([\w-]{16})\.([\w-]{42}[AEIMQUYcgkosw048])$/.exec(challenge) ?? [];
  if (!mac || Number(bits) > MAX_WORK_BITS) return undefined;
  return { minute: Number(minute), bits: Number(bits), issued: `${minute}.${bits}.${salt}`, mac };
}

/** Whether `digest` begins with `bits` zero bits. */
export function meetsWork(digest: Uint8Array, bits: number): boolean {
  if (!(Number.isInteger(bits) && bits >= 0 && bits <= digest.length * 8)) return false;
  for (let bit = 0; bit < bits; bit++) if (digest[bit >> 3]! & (0x80 >> (bit & 7))) return false;
  return true;
}

/** Finds the counter; scrypt yields to the page every few milliseconds, so it stays responsive. */
export async function solveWork(challenge: string): Promise<number> {
  const work = parseWork(challenge);
  if (!work) throw new Error("not a challenge this site writes");
  for (let counter = 0; ; counter++)
    if (meetsWork(await scryptAsync(utf8(challenge), utf8(String(counter)), FORM_WORK), work.bits)) return counter;
}
