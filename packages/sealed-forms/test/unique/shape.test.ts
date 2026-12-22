// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { isSemaphoreProof } from "../../src/unique/identity/index.ts";

const proof = (points: unknown) => ({
  merkleTreeDepth: 24,
  merkleTreeRoot: "1",
  message: "2",
  nullifier: "3",
  scope: "4",
  points,
});

describe("the proof's shape", () => {
  it("takes eight canonical decimal points", () => {
    expect(isSemaphoreProof(proof(["1", "2", "3", "4", "5", "6", "7", "0"]))).toBe(true);
    expect(isSemaphoreProof(proof(["1", "2", "3", "4", "5", "6", "7"]))).toBe(false);
    expect(isSemaphoreProof(proof(["1", "2", "3", "4", "5", "6", "7", "08"]))).toBe(false);
  });
  it("refuses an array of eight with a missing point", () => {
    const sparse: string[] = new Array<string>(8);
    sparse.fill("1", 0, 7);
    expect(isSemaphoreProof(proof(sparse))).toBe(false);
    const holeFirst: string[] = new Array<string>(8);
    holeFirst.fill("1", 1);
    expect(isSemaphoreProof(proof(holeFirst))).toBe(false);
  });
});
