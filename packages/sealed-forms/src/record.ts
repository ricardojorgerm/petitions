// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The sealed record: `HPKE.Seal(pk, info = infoLabel, aad = versionHash, pad256(JCS(envelope)))`. The envelope is
 * `{ v: 1, versionHash, fields }` and nothing else: a value the site writes itself is a field the form does not draw,
 * checked like an answer. The version hash is also the additional data, so a record cannot be moved to another version.
 */
import { fromHex, toHex } from "./primitives/encoding.ts";
import { hpkeSealedLength, readDescriptor, X_WING } from "./primitives/hpke.ts";
import { sealBytes } from "#sealing";
import { canonicalBytes } from "./primitives/jcs.ts";
import { isPaddedLength, pad, paddedLength, RecordError, type RecordEnvelope } from "./record-format.ts";

/**
 * Seals the envelope's three members and nothing else, with the hash in the lowercase hex the opener compares:
 * an object with more on it (a type allows that) or the hash written another way would otherwise seal a record
 * `openRecord` refuses. Fields that are not an object are refused here, before anything is encrypted.
 */
export async function sealRecord(
  publicKey: Uint8Array,
  record: RecordEnvelope,
  infoLabel: string,
): Promise<Uint8Array> {
  const { fields } = record;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    throw new RecordError("envelope", "the record's fields are not an object");
  const versionHash = fromHex(record.versionHash);
  const envelope: RecordEnvelope = { v: 1, versionHash: toHex(versionHash), fields };
  return sealBytes(publicKey, pad(canonicalBytes(envelope)), infoLabel, versionHash);
}

/** Sealed length for an envelope of `envelopeBytes` bytes, with at least one padded block. */
export const sealedRecordLength = (envelopeBytes: number): number =>
  hpkeSealedLength(X_WING, paddedLength(envelopeBytes));

/** Whether `sealed` is as long as a record of the suite it names, at most `maxBytes`: a request's check. */
export function isSealedRecord(sealed: Uint8Array, maxBytes: number): boolean {
  const named = readDescriptor(sealed, (suite) => isPaddedLength(sealed.length - hpkeSealedLength(suite, 0)));
  return named !== undefined && sealed.length <= maxBytes;
}
