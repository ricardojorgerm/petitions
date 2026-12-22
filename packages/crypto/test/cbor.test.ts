// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { decodeCbor, fromHex, toHex, type CborValue } from "../src/index.ts";
import { encodeCbor } from "@petitions/test-helpers/cbor";

describe("CBOR (RFC 8949)", () => {
  it("encodes RFC 8949 Appendix A examples", () => {
    const vectors: Array<[CborValue, string]> = [
      [0, "00"],
      [23, "17"],
      [24, "1818"],
      [1000, "1903e8"],
      [1000000, "1a000f4240"],
      [-1, "20"],
      [-1000, "3903e7"],
      ["IETF", "6449455446"],
      [Uint8Array.of(1, 2, 3, 4), "4401020304"],
      [[1, [2, 3], [4, 5]], "8301820203820405"],
      [
        new Map<number | string, CborValue>([
          ["b", 1],
          ["a", 2],
        ]),
        "a2616102616201",
      ],
      [{ tag: 18, value: [] }, "d280"],
    ];
    for (const [value, hex] of vectors) {
      expect(toHex(encodeCbor(value))).toBe(hex);
      expect(toHex(encodeCbor(decodeCbor(fromHex(hex))))).toBe(hex);
    }
  });
  it("rejects malformed and unsupported input", () => {
    expect(() => encodeCbor(1.5)).toThrow();
    expect(() => encodeCbor(2 ** 40)).toThrow(RangeError);
    expect(() => decodeCbor(fromHex("1b0000000000000001"))).toThrow();
    for (const hex of ["18", "19ff", "1affffff", "9affffffff", "baffffffff"])
      expect(() => decodeCbor(fromHex(hex))).toThrow();
    expect(() => decodeCbor(fromHex("0001"))).toThrow();
    expect(() => decodeCbor(fromHex("44010203"))).toThrow();
    expect(() => decodeCbor(fromHex(""))).toThrow();
    expect(() => decodeCbor(fromHex("f6"))).toThrow();
    expect(() => decodeCbor(fromHex("a1800102"))).toThrow();
    expect(() => decodeCbor(fromHex("81".repeat(20) + "00"))).toThrow();
  });
  it("round-trips generated values", () => {
    const leaf = fc.oneof(fc.integer({ min: -(2 ** 31), max: 2 ** 31 }), fc.string(), fc.uint8Array({ maxLength: 40 }));
    fc.assert(
      fc.property(fc.array(leaf, { maxLength: 8 }), (items) => {
        const encoded = encodeCbor(items);
        expect(encodeCbor(decodeCbor(encoded))).toEqual(encoded);
      }),
    );
  });
});

describe("strict CBOR", () => {
  it("refuses a map with a repeated key, which two readers could read differently", () => {
    // {1: 2, 1: 3}
    expect(() => decodeCbor(Uint8Array.of(0xa2, 0x01, 0x02, 0x01, 0x03))).toThrow("repeated CBOR map key");
    expect(decodeCbor(Uint8Array.of(0xa2, 0x01, 0x02, 0x02, 0x03))).toEqual(
      new Map([
        [1, 2],
        [2, 3],
      ]),
    );
  });
  it("encodes only a non-negative integer tag", () => {
    expect([...encodeCbor({ tag: 24, value: 1 })]).toEqual([0xd8, 24, 1]);
    for (const tag of [-1, 1.5, Number.NaN, 2 ** 53]) expect(() => encodeCbor({ tag, value: 1 })).toThrow(TypeError);
  });
  it("sorts map keys by encoded bytes, shorter first", () => {
    const map = new Map<string | number, number>([
      ["aa", 1],
      ["b", 2],
      [1, 3],
    ]);
    expect(toHex(encodeCbor(map))).toBe("a301036162026261610" + "1");
  });
});
