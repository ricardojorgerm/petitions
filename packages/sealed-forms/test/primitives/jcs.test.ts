// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { canonicalize } from "../../src/primitives/index.ts";

describe("JCS (RFC 8785)", () => {
  it("§3.2.2 example", () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(canonicalize(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });
  it("§3.2.3 sorts by UTF-16 code units", () => {
    const input = {
      "€": "Euro Sign",
      "\r": "Carriage Return",
      דּ: "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "😀": "Emoji: Grinning Face",
      "\u0080": "Control",
      ö: "Latin Small Letter O With Diaeresis",
    };
    const values = [...canonicalize(input).matchAll(/:"([^"]*)"/g)].map((match) => match[1]);
    expect(values).toEqual([
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });
  it("omits undefined members and rejects unsupported values", () => {
    expect(canonicalize({ b: 1, a: undefined, c: [undefined] })).toBe('{"b":1,"c":[null]}');
    expect(() => canonicalize(Number.NaN)).toThrow();
    expect(() => canonicalize(() => 1)).toThrow();
    expect(() => canonicalize(1n)).toThrow();
  });
  it("writes an array hole as null, as JSON.stringify does", () => {
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    const holes = [, 1];
    expect(canonicalize(holes)).toBe("[null,1]");
    expect(canonicalize(new Array(1))).toBe("[null]");
    expect(canonicalize({ list: new Array(2) })).toBe(JSON.stringify({ list: new Array(2) }));
  });
  it("refuses a lone surrogate in a string or a member name, and takes a pair", () => {
    for (const text of ["\uD800", "a\uDC00", "\uDBFF􏰀"]) {
      expect(() => canonicalize(text)).toThrow(TypeError);
      expect(() => canonicalize({ [text]: 1 })).toThrow(TypeError);
      expect(() => canonicalize([{ nested: text }])).toThrow(TypeError);
    }
    expect(canonicalize({ "😀": "😀" })).toBe('{"😀":"😀"}');
  });
  it("takes plain objects only, with or without a prototype", () => {
    for (const value of [new Date(0), new Map(), Uint8Array.of(1), new (class Point {})(), /x/])
      expect(() => canonicalize({ value })).toThrow(TypeError);
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });
    expect(canonicalize(bare)).toBe('{"a":1,"b":2}');
  });
  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const once = canonicalize(value);
        expect(canonicalize(JSON.parse(once))).toBe(once);
      }),
    );
  });
});
