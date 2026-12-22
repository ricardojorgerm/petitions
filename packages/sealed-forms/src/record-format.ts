// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The sealed record's format, shared by the writer and the opener: the envelope, the error a refused record carries and
 * the padding (the bytes, a `0x80` marker, then zeros to the shortest multiple of 256 bytes). The opener takes exactly
 * that, so what it accepts is what `sealRecord` writes.
 */

/** The record's top level. `v` is the envelope's version; a later one may extend the top level. */
export interface RecordEnvelope {
  v: 1;
  versionHash: string;
  fields: Record<string, unknown>;
}

/**
 * Why a record was refused: its padding, what it holds is not an envelope, or the version it is bound to. A code is
 * a contract; a message is not.
 */
export type RecordErrorCode = "padding" | "envelope" | "version";

export class RecordError extends Error {
  readonly code: RecordErrorCode;
  constructor(code: RecordErrorCode, message: string) {
    super(message);
    this.name = "RecordError";
    this.code = code;
  }
}

const PADDING_BLOCK = 256;

export const paddedLength = (length: number) => Math.ceil((length + 1) / PADDING_BLOCK) * PADDING_BLOCK;

/** Whether `length` is one `pad` can write: the shortest holds one block. */
export const isPaddedLength = (length: number) => length > 0 && length % PADDING_BLOCK === 0;

export function pad(bytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(paddedLength(bytes.length));
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  return padded;
}

/** The bytes before the padding, or `undefined` when the padding is not exactly what `pad` writes. */
export function unpad(padded: Uint8Array): Uint8Array | undefined {
  const end = padded.lastIndexOf(0x80);
  if (end < 0 || padded.length !== paddedLength(end) || padded.subarray(end + 1).some((byte) => byte !== 0))
    return undefined;
  return padded.subarray(0, end);
}
