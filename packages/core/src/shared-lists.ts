// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A shared delivery list's locked file, as the author's browser writes it and the site keeps it. */

/** The opening `RasterPdf` writes. Left unencrypted on purpose: an upload must start with exactly these bytes. */
export const PDF_OPENING = new TextEncoder().encode("%PDF-1.4\n%âãÏÓ\n");

/** The PDF after its opening is sealed this many bytes at a time, each chunk gaining a tag. */
export const CHUNK_BYTES = 2 ** 20;
export const TAG_BYTES = 16;

/** The locked file goes up and down in parts of this size, the last one shorter; the store keeps one object each. */
export const PART_BYTES = 8 * 2 ** 20;
export const MAX_SHARED_LIST_BYTES = 100_000_000;

/** The size of a PDF of `pdfBytes` once locked: its opening, then every chunk with its tag (at least one chunk). */
export const lockedBytes = (pdfBytes: number): number =>
  pdfBytes + TAG_BYTES * Math.max(1, Math.ceil((pdfBytes - PDF_OPENING.length) / CHUNK_BYTES));

/** The size of the PDF a locked file of `bytes` holds: `lockedBytes` undone. */
export const unlockedBytes = (bytes: number): number =>
  bytes - TAG_BYTES * Math.max(1, Math.ceil((bytes - PDF_OPENING.length) / (CHUNK_BYTES + TAG_BYTES)));

/** How many parts a locked file of `bytes` is sent in. */
export const partCount = (bytes: number): number => Math.ceil(bytes / PART_BYTES);

/** The length part `n` (from 1) of a locked file of `bytes` must have. */
export const partLength = (bytes: number, n: number): number => Math.min(PART_BYTES, bytes - (n - 1) * PART_BYTES);
