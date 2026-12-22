// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Opening a sealed record: the HPKE opening, the padding, the envelope's shape and the version it must answer. The
 * fields were written by a stranger, so they are `unknown` until the caller checks their shape.
 */
import { fromUtf8, toHex } from "../primitives/encoding.ts";
import { RecordError, unpad, type RecordEnvelope } from "../record-format.ts";
import { openBytes } from "./hpke.ts";

const ENVELOPE_KEYS = ["fields", "v", "versionHash"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Exactly the three keys, and `v` the one this code reads: a record in another shape is refused, not guessed at. */
function isEnvelope(value: unknown): value is RecordEnvelope {
  return (
    isObject(value) &&
    Object.keys(value).sort().join() === ENVELOPE_KEYS.join() &&
    value["v"] === 1 &&
    typeof value["versionHash"] === "string" &&
    isObject(value["fields"])
  );
}

/** The padded bytes as JSON, or `undefined` when they are not UTF-8 or not JSON. */
function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(fromUtf8(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Throws a `RecordError` for bad padding, for what is not an envelope (text that is not UTF-8 or not JSON
 * included), or for another version, and the opening's own error when it does not open.
 */
export async function openRecord(
  privateKey: Uint8Array,
  ciphertext: Uint8Array,
  infoLabel: string,
  versionHash: Uint8Array,
): Promise<RecordEnvelope> {
  const json = unpad(await openBytes(privateKey, ciphertext, infoLabel, versionHash));
  if (!json) throw new RecordError("padding", "invalid padding");
  // What authenticated and is padded as the writer pads, but is no JSON, is a malformed record, not a failed opening.
  const record = parseJson(json);
  if (!isEnvelope(record)) throw new RecordError("envelope", "not a record envelope");
  if (record.versionHash !== toHex(versionHash)) throw new RecordError("version", "record bound to another version");
  return record;
}
