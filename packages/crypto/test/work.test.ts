// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { toBase64Url } from "../src/index.ts";
import { FORM_WORK, meetsWork, parseWork, solveWork } from "../src/protocol/work.ts";

const salt = toBase64Url(new Uint8Array(12).fill(7));
const mac = toBase64Url(new Uint8Array(32).fill(9));
const challenge = (bits: number | string) => `29000000.${bits}.${salt}.${mac}`;

describe("the proof of work", () => {
  it("finds a counter whose scrypt over the challenge begins with the zero bits the challenge asks for", async () => {
    const counter = await solveWork(challenge(4));
    const { N, r, p, dkLen } = FORM_WORK;
    expect(scryptSync(challenge(4), String(counter), dkLen, { N, r, p })[0]! >> 4).toBe(0);
  });

  it("counts leading zero bits across bytes", () => {
    expect(meetsWork(Uint8Array.of(0, 0x7f), 9)).toBe(true);
    expect(meetsWork(Uint8Array.of(0, 0x80), 9)).toBe(false);
  });

  it("never counts more bits than the digest has, nor a part or negative bit", () => {
    for (const bits of [17, 1.5, -1, Number.NaN]) expect(meetsWork(new Uint8Array(2), bits)).toBe(false);
  });

  it("reads only a challenge in the one spelling the server writes", () => {
    expect(parseWork(challenge(2))).toMatchObject({ minute: 29000000, bits: 2 });
    for (const variant of [
      `${challenge(2)}.x`,
      `${challenge(2)}=`,
      `${challenge(2)}!!`,
      `${challenge(2).slice(0, -1)}l`, // the MAC ends in "k": "l" sets a padding bit, for the same bytes
      challenge("02"),
      challenge(1.5),
      `29000000.2.${salt}A.${mac}`,
      `x.2.${salt}.${mac}`,
    ])
      expect(parseWork(variant)).toBeUndefined();
  });

  it("does not work for a server asking more bits than a visitor's device should spend", async () => {
    await expect(solveWork(challenge(40))).rejects.toThrow();
    await expect(solveWork("29000000.2.salt.mac")).rejects.toThrow();
  });
});
