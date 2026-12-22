// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Deterministic CBOR encoding (RFC 8949 §4.2.1: shortest heads, sorted map keys), for tests that build COSE keys
 * and WebAuthn structures; the site only decodes them (`decodeCbor`).
 */
import { concatBytes, utf8, type CborValue } from "@petitions/crypto";

function head(majorType: number, argument: number): Uint8Array {
  // A length is one already; a tag comes from the caller and must be a CBOR unsigned integer too.
  if (!Number.isSafeInteger(argument) || argument < 0)
    throw new TypeError("CBOR argument must be a non-negative integer");
  if (argument < 24) return Uint8Array.of((majorType << 5) | argument);
  if (argument < 0x100) return Uint8Array.of((majorType << 5) | 24, argument);
  if (argument < 0x10000) return Uint8Array.of((majorType << 5) | 25, argument >> 8, argument & 0xff);
  if (argument < 0x100000000) {
    const output = new Uint8Array(5);
    output[0] = (majorType << 5) | 26;
    new DataView(output.buffer).setUint32(1, argument, false);
    return output;
  }
  throw new RangeError("CBOR argument too large for this encoder");
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  /* v8 ignore next -- CBOR encodings are prefix-free, so distinct keys differ at some index */
  return left.length - right.length;
}

export function encodeCbor(value: CborValue): Uint8Array {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("only integers are supported");
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (value instanceof Uint8Array) return concatBytes(head(2, value.length), value);
  if (typeof value === "string") {
    const bytes = utf8(value);
    return concatBytes(head(3, bytes.length), bytes);
  }
  if (Array.isArray(value)) return concatBytes(head(4, value.length), ...value.map(encodeCbor));
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([key, item]) => [encodeCbor(key), encodeCbor(item)] as const);
    entries.sort((left, right) => compareBytes(left[0], right[0]));
    return concatBytes(head(5, entries.length), ...entries.flatMap(([key, item]) => [key, item]));
  }
  return concatBytes(head(6, value.tag), encodeCbor(value.value));
}
