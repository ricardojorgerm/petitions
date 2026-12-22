// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Pure in-memory scratch invariants: HRW shard placement and MemoryShard budgets, sealing, and epoch fencing. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { IntakeOperation } from "@petitions/core";
import { ScratchBusy, ScratchFenced } from "../src/scratch.ts";
import { desiredPlacement } from "../src/scratch/placement/desired-placement.ts";
import { MemoryShard, memoryShards } from "../src/scratch/shards.ts";

describe("HRW shard placement", () => {
  it("assigns min(nodes, copies) distinct stores per shard, invariant to node order, with minimal movement on join/leave", () => {
    const nodeArb = fc.uniqueArray(fc.stringMatching(/^[a-z0-9-]{3,12}$/), { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(nodeArb, fc.integer({ min: 1, max: 4 }), (nodes, copies) => {
        const placed = desiredPlacement(nodes, copies);
        expect([...placed.keys()]).toEqual(Array.from({ length: 18 }, (_, shard) => shard));
        for (const stores of placed.values()) {
          expect(stores).toHaveLength(Math.min(nodes.length, copies));
          expect(new Set(stores).size).toBe(stores.length);
        }
        expect(desiredPlacement([...nodes].reverse(), copies)).toEqual(placed);
      }),
    );
    expect([...desiredPlacement([], 2).values()].every((stores) => stores.length === 0)).toBe(true);

    // Adding a node moves only shards that the new node now owns (and leaving reverses it).
    const nodes = ["node-a", "node-b", "node-c", "node-d"];
    const before = desiredPlacement(nodes.slice(0, 3), 1);
    const after = desiredPlacement(nodes, 1);
    let moved = 0;
    for (const [shard, [owner]] of after) {
      if (owner === before.get(shard)![0]) continue;
      expect(owner).toBe("node-d");
      moved++;
    }
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(18);
  });
});

const SLOT_MINUTES = 15;
const slotEnds = (slotNo: number) => new Date((slotNo + 1) * SLOT_MINUTES * 60_000);

function signature(id: string, ticket: number, slotNo = 1): IntakeOperation {
  return {
    kind: "submission",
    id,
    slotNo,
    slotMinutes: SLOT_MINUTES,
    ticketHash: new Uint8Array(32).fill(ticket),
    ciphertextHash: new Uint8Array(32),
    epochId: "e",
    row: { record: "x".repeat(3_000) },
  } as unknown as IntakeOperation;
}

function admission(id: string, groupId: string): IntakeOperation {
  return {
    kind: "admission",
    id,
    slotNo: 1,
    slotMinutes: SLOT_MINUTES,
    groupId,
    commitment: id,
    tokenHash: new Uint8Array(32).fill(id.length),
    epochId: "e",
    groupRoot: {},
  } as unknown as IntakeOperation;
}

describe("a scratch shard in memory", () => {
  it("accepts an operation once, refuses another spending the same ticket, and enforces its pending budget", () => {
    const [shard] = memoryShards(18 * 10_000);
    expect(shard!.accept(signature("a", 1))).toBe("accepted");
    expect(shard!.accept(signature("a", 1))).toBe("duplicate");
    expect(shard!.accept(signature("b", 1))).toBe("spent");
    expect(shard!.has("a")).toBe(true);
    expect(shard!.has("b")).toBe(false);
    expect(shard!.accept(signature("b", 2))).toBe("accepted");
    expect(shard!.accept(signature("c", 3))).toBe("accepted");
    expect(() => shard!.accept(signature("d", 4))).toThrow(ScratchBusy);
    shard!.dropImported(slotEnds(1));
    expect(shard!.has("a")).toBe(false);
    expect(shard!.accept(signature("d", 4))).toBe("accepted");
  });

  it("versions deterministically by operation sequence, seals closed slots by content, lists pending groups, and fences epochs", () => {
    const [first, second, other] = [0, 1, 2].map(() => new MemoryShard(3, 1_000_000));
    for (const shard of [first!, second!]) {
      shard.accept(signature("b", 2, 1));
      shard.accept(signature("a", 1, 1));
      shard.accept(signature("later", 3, 2));
    }
    other!.accept(signature("b", 2, 1));
    other!.accept(signature("c", 9, 1));
    other!.accept(signature("later", 3, 2));
    expect(second!.version).toEqual(first!.version);
    expect(other!.version.hash).not.toBe(first!.version.hash);

    expect(first!.seal(slotEnds(0))).toBeUndefined();
    const batch = first!.seal(slotEnds(1))!;
    expect(batch.operations.map((op) => op.id)).toEqual(["a", "b"]);
    expect(second!.seal(slotEnds(1))).toEqual(batch);
    first!.dropImported(slotEnds(1));
    expect(first!.seal(slotEnds(1))).toBeUndefined();
    expect(first!.has("later")).toBe(true);
    expect(first!.version).toEqual(second!.version);

    const groupShard = new MemoryShard(16, 1_000_000);
    groupShard.accept(admission("m1", "g"));
    groupShard.accept(admission("m22", "other"));
    expect(groupShard.pendingGroup("g").map((op) => op.id)).toEqual(["m1"]);

    expect(groupShard.stamp(2n)).toBe(true);
    expect(groupShard.stamp(2n)).toBe(false);
    expect(groupShard.version.epoch).toBe(2n);
    expect(() => groupShard.stamp(1n)).toThrow(ScratchFenced);
  });
});
