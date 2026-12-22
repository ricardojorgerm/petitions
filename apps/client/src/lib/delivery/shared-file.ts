// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A delivery list locked for its link: from the link's secret come the file's name and
 * its key; the PDF's fixed opening stays clear and the rest is sealed in chunks whose nonce carries the chunk's
 * number and whether it is the last (the STREAM construction), so a dropped, moved or added chunk fails to open.
 */
import { concatBytes, copyIntoFreshBuffer, hkdfSha256, sharedListLabel, toBase64Url, utf8 } from "@petitions/crypto";
import { CHUNK_BYTES, PART_BYTES, PDF_OPENING, TAG_BYTES } from "@petitions/core/shared-lists";
import { CodedError } from "../site/coded-error.ts";

const NONCE_BYTES = 12;
/** What unlocking throws for a file that is not the link's whole file as it was locked. */
const damaged = () => new CodedError("list-damaged");

/** The name the site and the store know the file by: 22 characters that do not lead back to the secret. */
export async function sharedFileId(secret: Uint8Array): Promise<string> {
  return toBase64Url(await hkdfSha256(secret, new Uint8Array(), sharedListLabel("name"), 16));
}

/** The chunk's number in 11 bytes, big-endian, then 1 on the last chunk and 0 on every other. */
function chunkNonce(index: number, last: boolean): Uint8Array {
  const nonce = new Uint8Array(NONCE_BYTES);
  new DataView(nonce.buffer).setBigUint64(NONCE_BYTES - 9, BigInt(index));
  nonce[NONCE_BYTES - 1] = last ? 1 : 0;
  return nonce;
}

/** Seals and opens one file's chunks under its link's key, with the file's clear opening bound to every chunk. */
async function fileCipher(secret: Uint8Array, opening: Uint8Array) {
  const raw = await hkdfSha256(secret, new Uint8Array(), sharedListLabel("key"), 32);
  const key = await crypto.subtle.importKey("raw", copyIntoFreshBuffer(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
  const additionalData = copyIntoFreshBuffer(concatBytes(utf8(sharedListLabel("chunk")), opening));
  const parameters = (index: number, last: boolean) => ({
    name: "AES-GCM",
    iv: copyIntoFreshBuffer(chunkNonce(index, last)),
    additionalData,
  });
  return {
    seal: async (chunk: Uint8Array, index: number, last: boolean) =>
      new Uint8Array(await crypto.subtle.encrypt(parameters(index, last), key, copyIntoFreshBuffer(chunk))),
    /** Throws `damaged` when `sealed` is not this file's chunk at `index`, or not the last one when `last` says it is. */
    open: (sealed: Uint8Array, index: number, last: boolean) =>
      crypto.subtle.decrypt(parameters(index, last), key, copyIntoFreshBuffer(sealed)).then(
        (plain) => new Uint8Array(plain),
        () => {
          throw damaged();
        },
      ),
  };
}

/** The bytes of `source` regrouped into pieces of `size`, the first of `first` and the last shorter. */
async function* inPieces(source: AsyncIterable<Uint8Array>, size: number, first = size): AsyncGenerator<Uint8Array> {
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  let wanted = first;
  for await (const bytes of source) {
    held.push(bytes);
    heldBytes += bytes.length;
    while (heldBytes >= wanted) {
      const joined = concatBytes(...held);
      yield joined.subarray(0, wanted);
      held = [joined.subarray(wanted)];
      heldBytes -= wanted;
      wanted = size;
    }
  }
  if (heldBytes > 0) yield concatBytes(...held);
}

/** Each of `source`'s pieces with whether it is the last: one is held back until the next comes or none does. */
async function* markingLast(source: AsyncIterable<Uint8Array>): AsyncGenerator<[Uint8Array, boolean]> {
  let pending: Uint8Array | undefined;
  for await (const piece of source) {
    if (pending) yield [pending, false];
    pending = piece;
  }
  if (pending) yield [pending, true];
}

/** The PDF's opening as it is, then each chunk sealed, as the PDF's bytes come. */
async function* lockedPieces(pdf: AsyncIterable<Uint8Array>, secret: Uint8Array): AsyncGenerator<Uint8Array> {
  const pieces = inPieces(pdf, CHUNK_BYTES, PDF_OPENING.length);
  const opening = (await pieces.next()).value ?? new Uint8Array();
  const cipher = await fileCipher(secret, opening);
  yield opening;
  let index = 0;
  for await (const [chunk, last] of markingLast(pieces)) yield cipher.seal(chunk, index++, last);
}

/**
 * The locked file in the parts it is uploaded in (`PART_BYTES`, the last shorter), from the PDF's bytes as they come:
 * the PDF is read only as the parts are asked for.
 */
export function lockFile(pdf: AsyncIterable<Uint8Array>, secret: Uint8Array): AsyncGenerator<Uint8Array> {
  return inPieces(lockedPieces(pdf, secret), PART_BYTES);
}

/**
 * The PDF back from the locked file's bytes, piece by piece as they arrive: each chunk once it opens, the first with
 * the opening it proves. Throws `damaged` at the first piece that does not: another link's file, a changed opening, or
 * a chunk dropped, moved or added (the last chunk must say it is the last, and nothing may follow it).
 */
export async function* unlockFile(locked: AsyncIterable<Uint8Array>, secret: Uint8Array): AsyncGenerator<Uint8Array> {
  const pieces = inPieces(locked, CHUNK_BYTES + TAG_BYTES, PDF_OPENING.length);
  const opening = (await pieces.next()).value ?? new Uint8Array();
  const cipher = await fileCipher(secret, opening);
  let index = 0;
  for await (const [sealed, last] of markingLast(pieces)) {
    const plain = await cipher.open(sealed, index, last);
    // The first chunk proves the opening too, so the opening is released with it.
    yield index++ === 0 ? concatBytes(opening, plain) : plain;
  }
  if (index === 0) throw damaged();
}
