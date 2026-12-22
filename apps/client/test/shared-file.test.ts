// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { concatBytes, randomBytes } from "@petitions/crypto";
import {
  CHUNK_BYTES,
  lockedBytes,
  PART_BYTES,
  PDF_OPENING,
  TAG_BYTES,
  unlockedBytes,
} from "@petitions/core/shared-lists";
import { lockFile, sharedFileId, unlockFile } from "../src/lib/delivery/shared-file.ts";

/** A PDF-like file of `bytes`: the list's opening, then bytes of no pattern. */
function pdfOf(bytes: number): Uint8Array {
  const rest = new Uint8Array(bytes - PDF_OPENING.length);
  for (let start = 0; start < rest.length; start += 65_536)
    crypto.getRandomValues(rest.subarray(start, start + 65_536));
  return concatBytes(PDF_OPENING, rest);
}

/** `bytes` arriving `size` at a time, as drawn pages do; `taken` counts the bytes asked for so far. */
function arriving(bytes: Uint8Array, size: number) {
  const source = {
    taken: 0,
    async *[Symbol.asyncIterator]() {
      for (let start = 0; start < bytes.length; start += size) {
        source.taken = Math.min(bytes.length, start + size);
        yield bytes.subarray(start, start + size);
      }
    },
  };
  return source;
}

async function collect(pieces: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const all: Uint8Array[] = [];
  for await (const piece of pieces) all.push(piece);
  return concatBytes(...all);
}

async function* oneArrival(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

const unlocked = (locked: Uint8Array, secret: Uint8Array) => collect(unlockFile(oneArrival(locked), secret));

/** Where the sealed chunk `index` starts in a locked file. */
const chunkStart = (index: number) => PDF_OPENING.length + index * (CHUNK_BYTES + TAG_BYTES);

describe("a delivery list locked for its link", () => {
  const secret = randomBytes(16);
  const pdf = pdfOf(2 * CHUNK_BYTES + 5_000);
  const lockedOnce = collect(lockFile(arriving(pdf, 150_000), secret));

  it("unlocks to the same bytes with its link, and with no other", async () => {
    const locked = await lockedOnce;
    expect(await unlocked(locked, secret)).toEqual(pdf);
    await expect(unlocked(locked, randomBytes(16))).rejects.toMatchObject({ code: "list-damaged" });
  });

  it("locks the PDF alike however its bytes arrive", async () => {
    for (const size of [7_001, CHUNK_BYTES, pdf.length])
      expect(await collect(lockFile(arriving(pdf, size), secret)), String(size)).toEqual(await lockedOnce);
  });

  it("reads the PDF only as its parts are asked for: a part waiting to be sent holds the drawing back", async () => {
    const source = arriving(pdfOf(3 * PART_BYTES), 200_000);
    const parts = lockFile(source, secret);
    await parts.next();
    expect(source.taken).toBeLessThanOrEqual(PART_BYTES + CHUNK_BYTES + 200_000);
    await parts.next();
    expect(source.taken).toBeLessThanOrEqual(2 * PART_BYTES + CHUNK_BYTES + 200_000);
  });

  it("unlocks a file that arrives in pieces of any size", async () => {
    const locked = await lockedOnce;
    async function* inSmallPieces() {
      for (let start = 0; start < locked.length; start += 70_001) yield locked.subarray(start, start + 70_001);
    }
    expect(await collect(unlockFile(inSmallPieces(), secret))).toEqual(pdf);
  });

  it("refuses a file whose last chunk is dropped, whose chunks are moved, that has bytes after its end, or whose opening changed", async () => {
    const locked = await lockedOnce;
    const [first, second, last] = [0, 1, 2].map((index) => locked.subarray(chunkStart(index), chunkStart(index + 1)));
    const opening = locked.subarray(0, PDF_OPENING.length);
    const changedOpening = locked.slice();
    changedOpening[5] = changedOpening[5]! ^ 1;
    for (const damaged of [
      locked.subarray(0, chunkStart(2)),
      concatBytes(opening, second!, first!, last!),
      concatBytes(locked, new Uint8Array([0])),
      changedOpening,
    ])
      await expect(unlocked(damaged, secret)).rejects.toMatchObject({ code: "list-damaged" });
  });

  it("is uploaded in whole parts that add up to its locked size, the first starting with the PDF's opening", async () => {
    const large = pdfOf(2 * PART_BYTES + 12_345);
    const parts: Uint8Array[] = [];
    for await (const part of lockFile(arriving(large, 300_000), secret)) parts.push(part);
    expect(parts.map((part) => part.length)).toEqual([
      PART_BYTES,
      PART_BYTES,
      lockedBytes(large.length) - 2 * PART_BYTES,
    ]);
    expect(parts[0]!.subarray(0, PDF_OPENING.length)).toEqual(PDF_OPENING);
  });

  it("tells a locked file's size back into its PDF's, whatever the PDF's size", async () => {
    for (const bytes of [PDF_OPENING.length, 20, CHUNK_BYTES, CHUNK_BYTES + 19, CHUNK_BYTES + 20, 5 * CHUNK_BYTES + 7])
      expect(unlockedBytes(lockedBytes(bytes)), String(bytes)).toBe(bytes);
  });

  it("names the same link's file alike every time, and another link's file differently", async () => {
    const name = await sharedFileId(secret);
    expect(name).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await sharedFileId(secret.slice())).toBe(name);
    expect(await sharedFileId(randomBytes(16))).not.toBe(name);
  });
});
