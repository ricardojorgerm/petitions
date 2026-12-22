// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Opening a sealed statement; why none of its labels is trusted is in statement.ts (@petitions/core). */
import { HEX_256, isObject, LABELS, RecordError, sealedRecordLength, type RecordEnvelope } from "@petitions/crypto";
import { openRecord } from "@petitions/crypto/open";
import { isBase64UrlOf, isProof, type Statement, type StatementKind } from "@petitions/core/statement";
import { SEALED_VERSION, SEALED_VERSION_ID } from "@petitions/core/field-model";
import { MAX_RECORD_BYTES } from "../delivery/record-shape.ts";
import { pick } from "./decode.ts";

const CHALLENGE_BYTES = 32;
/** A ticket token is a SHA-256 hash. */
const TOKEN_BYTES = 32;
/** As long as the largest record sealed to a new petition's key (statements are far shorter): anything longer is not opened. */
export const MAX_SEALED_BYTES = sealedRecordLength(MAX_RECORD_BYTES);

const isHash = (value: unknown) => typeof value === "string" && HEX_256.test(value);

type Check = (value: unknown) => boolean;

/** Each kind's signers, and for each, every key of what it states with that key's check: nothing more is taken. */
const SHAPES: { [Kind in StatementKind]: Partial<Record<string, Record<string, Check>>> } = {
  signature: {
    member: { ciphertextHash: isHash, ticketToken: isBase64UrlOf(TOKEN_BYTES), proof: isProof("semaphore") },
    author: { ciphertextHash: isHash, proof: isProof("publication") },
    guest: { ciphertextHash: isHash, proof: isProof("none") },
  },
  withdrawal: {
    member: { challenge: isBase64UrlOf(CHALLENGE_BYTES), proof: isProof("semaphore") },
    guest: { proof: isProof("secret") },
  },
};

/**
 * The statement in a record's fields, when they are of this release's `_version` and one of `kind`'s shapes; only
 * the keys it knows are read and copied out, each checked. Another version is not read at all.
 */
function decodeStatement<Kind extends StatementKind>(
  fields: RecordEnvelope["fields"],
  kind: Kind,
): Extract<Statement, { kind: Kind }> | "other-version" | undefined {
  if (fields[SEALED_VERSION_ID] !== SEALED_VERSION) return "other-version";
  const { _kind: label, _signer: signer, _data: data } = fields;
  // Own keys only: a signer named `constructor` is no signer.
  const shape = typeof signer === "string" && Object.hasOwn(SHAPES[kind], signer) ? SHAPES[kind][signer] : undefined;
  if (label !== kind || !shape || !isObject(data)) return undefined;
  const known = pick(data, Object.keys(shape));
  if (!Object.entries(shape).every(([key, check]) => check(known[key]))) return undefined;
  return { kind, signer, data: known } as Extract<Statement, { kind: Kind }>;
}

/**
 * Opens a sealed statement the caller expects to be of `kind`, from the table it read. Throws when it does not open
 * with this key, label and version; `"other-version"` when it opened but another release's layout sealed it;
 * `undefined` when what opens is not a record the sealer writes or not a statement of that kind, so hostile content
 * is counted by the caller, never acted on.
 */
export async function openStatement<Kind extends StatementKind>(
  petitionKey: Uint8Array,
  versionHash: Uint8Array,
  sealed: Uint8Array,
  kind: Kind,
): Promise<Extract<Statement, { kind: Kind }> | "other-version" | undefined> {
  if (sealed.length > MAX_SEALED_BYTES) return undefined;
  let record: RecordEnvelope;
  try {
    record = await openRecord(petitionKey, sealed, LABELS.sealStatement, versionHash);
  } catch (error) {
    if (error instanceof RecordError) return undefined;
    throw error;
  }
  return decodeStatement(record.fields, kind);
}
