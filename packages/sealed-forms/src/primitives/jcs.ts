// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** JSON Canonicalization Scheme, RFC 8785: members sorted by the UTF-16 code units of their names (§3.2.3). */
import { utf8 } from "./encoding.ts";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A UTF-16 code unit of a surrogate with no partner: in `u` mode a pair is one code point and does not match. */
const LONE_SURROGATE = /\p{Surrogate}/u;

function canonicalString(text: string): string {
  if (LONE_SURROGATE.test(text)) throw new TypeError("JCS cannot encode a lone surrogate");
  return JSON.stringify(text);
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The canonical JSON text of `value`, which may hold null, booleans, finite numbers, strings, arrays and plain
 * objects (prototype `Object.prototype` or null). Throws for anything else (a date, a map, a byte array, a class's
 * instance, a non-finite number) and for a string or member name with a lone UTF-16 surrogate, which is not Unicode
 * (RFC 8785 §3.2.2.2). Like `JSON.stringify`, it omits `undefined` members and writes `undefined` or missing array
 * items as `null`.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("JCS cannot encode non-finite numbers");
      return JSON.stringify(value);
    case "string":
      return canonicalString(value);
    case "object": {
      if (Array.isArray(value)) {
        // Every index, holes included: `map` skips a hole, which would write `[,1]`. A hole is `null`, as
        // JSON.stringify writes it.
        return `[${Array.from(value, (item) => (item === undefined ? "null" : canonicalize(item))).join(",")}]`;
      }
      if (!isPlainObject(value)) throw new TypeError("JCS cannot encode an object that is not plain");
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort(compareUtf16);
      return `{${keys.map((key) => `${canonicalString(key)}:${canonicalize(record[key])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`JCS cannot encode ${typeof value}`);
  }
}

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : 1; // keys are unique, so never equal
}

export function canonicalBytes(value: unknown): Uint8Array {
  return utf8(canonicalize(value));
}
