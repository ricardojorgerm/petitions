// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Minimal CBOR decoding (RFC 8949): only what COSE keys and WebAuthn structures use. */
import { fromUtf8 } from "@petitions/sealed-forms/primitives";

export type CborValue =
  number | Uint8Array | string | CborValue[] | Map<number | string, CborValue> | { tag: number; value: CborValue };

/** The value of a CBOR item; throws on truncated, malformed or unsupported input. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  let offset = 0;
  const readArgument = (additional: number): number => {
    if (additional < 24) return additional;
    const width = additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : 0;
    if (offset + width > bytes.length) throw new TypeError("truncated CBOR argument");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (additional === 24) return bytes[offset++]!;
    if (additional === 25) {
      const result = view.getUint16(offset, false);
      offset += 2;
      return result;
    }
    if (additional === 26) {
      const result = view.getUint32(offset, false);
      offset += 4;
      return result;
    }
    throw new TypeError("unsupported CBOR argument length");
  };
  const readItem = (depth: number): CborValue => {
    if (depth > 16) throw new TypeError("CBOR nesting too deep");
    if (offset >= bytes.length) throw new TypeError("truncated CBOR");
    const initial = bytes[offset++]!;
    const majorType = initial >> 5;
    const argument = readArgument(initial & 31);
    switch (majorType) {
      case 0:
        return argument;
      case 1:
        return -1 - argument;
      case 2:
      case 3: {
        if (offset + argument > bytes.length) throw new TypeError("truncated CBOR string");
        const slice = bytes.slice(offset, offset + argument);
        offset += argument;
        return majorType === 2 ? slice : fromUtf8(slice);
      }
      case 4:
        if (argument > bytes.length - offset) throw new TypeError("truncated CBOR array");
        return Array.from({ length: argument }, () => readItem(depth + 1));
      case 5: {
        if (argument > Math.floor((bytes.length - offset) / 2)) throw new TypeError("truncated CBOR map");
        const map = new Map<number | string, CborValue>();
        for (let index = 0; index < argument; index++) {
          const key = readItem(depth + 1);
          if (typeof key !== "number" && typeof key !== "string") throw new TypeError("unsupported map key");
          // A repeated key would let two readers see different values (RFC 8949 §5.6): refused.
          if (map.has(key)) throw new TypeError("repeated CBOR map key");
          map.set(key, readItem(depth + 1));
        }
        return map;
      }
      case 6:
        return { tag: argument, value: readItem(depth + 1) };
      default:
        throw new TypeError("unsupported CBOR major type");
    }
  };
  const result = readItem(0);
  if (offset !== bytes.length) throw new TypeError("trailing CBOR bytes");
  return result;
}
