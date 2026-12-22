// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  bytesEqual,
  bytesToBigInt,
  concatLengthPrefixed,
  fromBase64Url,
  fromHex,
  fromUtf8,
  hmacSha256,
  sha256,
  toBase64Url,
  toHex,
  utf8,
} from "../../src/primitives/index.ts";

describe("encodings", () => {
  it("RFC 4648 base64url vectors", () => {
    const vectors: Array<[string, string]> = [
      ["", ""],
      ["f", "Zg"],
      ["fo", "Zm8"],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg"],
      ["fooba", "Zm9vYmE"],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, base64] of vectors) {
      expect(toBase64Url(utf8(plain))).toBe(base64);
      expect(fromUtf8(fromBase64Url(base64))).toBe(plain);
    }
    expect(toBase64Url(Uint8Array.of(0xfb, 0xff))).toBe("-_8");
  });
  it("rejects malformed input", () => {
    expect(() => fromBase64Url("a")).toThrow();
    expect(() => fromBase64Url("a+b/")).toThrow();
    // One spelling per value: the same byte with its unused trailing bits set is refused.
    expect(fromBase64Url("AA")).toEqual(Uint8Array.of(0));
    expect(() => fromBase64Url("AB")).toThrow();
    const hash = toBase64Url(new Uint8Array(32).fill(7));
    expect(() => fromBase64Url(hash.slice(0, -1) + "d")).toThrow();
    expect(() => fromHex("abc")).toThrow();
    expect(() => fromHex("zz")).toThrow();
    expect(() => fromUtf8(Uint8Array.of(0xff))).toThrow();
  });
  it("round-trips arbitrary bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
        expect(bytesEqual(fromBase64Url(toBase64Url(bytes)), bytes)).toBe(true);
        expect(bytesEqual(fromHex(toHex(bytes)), bytes)).toBe(true);
      }),
    );
  });
  it("length-prefixed concatenation is injective", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 5 }), fc.array(fc.string(), { maxLength: 5 }), (left, right) => {
        const same = left.length === right.length && left.every((item, index) => item === right[index]);
        expect(bytesEqual(concatLengthPrefixed(...left), concatLengthPrefixed(...right))).toBe(same);
      }),
    );
  });
  it("bytesEqual and bytesToBigInt", () => {
    expect(bytesEqual(Uint8Array.of(1), Uint8Array.of(1, 2))).toBe(false);
    expect(bytesEqual(Uint8Array.of(1, 3), Uint8Array.of(1, 2))).toBe(false);
    expect(bytesToBigInt(Uint8Array.of(1, 0))).toBe(256n);
  });
  it("matches FIPS 180-4 SHA-256 and RFC 4231 HMAC-SHA256 known answers", async () => {
    expect(toHex(await sha256(utf8("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(toHex(await hmacSha256(new Uint8Array(20).fill(0x0b), utf8("Hi There")))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
  });
});
