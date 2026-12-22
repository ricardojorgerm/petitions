// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it, vi } from "vitest";
import { groupRoot } from "@petitions/crypto/semaphore-identity";
import type { CommitmentBatch, GroupRootRow } from "../src/rows.ts";
import { nextGroupRoot, type ReservedLeaf } from "../src/services/membership/group-tree.ts";

/** Main as the tree reads it: numbered batches and their stored roots. Counts the reads from the first leaf. */
function fakeMain(groupId: string) {
  const batches: CommitmentBatch[] = [];
  const roots: GroupRootRow[] = [];
  const reads = { full: 0, leaves: 0 };
  const storage = {
    async getGroupRoot(id: string, batchNo: number) {
      return id === groupId ? roots.find((row) => row.batchNo === batchNo) : undefined;
    },
    groupRootEdge: async () => undefined,
    async listCommitmentBatches(id: string, afterBatch: number, throughBatch: number) {
      if (afterBatch === 0) reads.full++;
      const found =
        id === groupId ? batches.filter((batch) => batch.batchNo > afterBatch && batch.batchNo <= throughBatch) : [];
      reads.leaves += found.reduce((n, batch) => n + batch.commitments.length, 0);
      return found.map((batch) => ({ ...batch, commitments: [...batch.commitments] }));
    },
  };
  const leaves = () => batches.flatMap((batch) => batch.commitments);
  const rowFor = (batchNo: number, root: string, size: number): GroupRootRow => ({
    groupId,
    batchNo,
    root,
    size,
    slotNo: 1,
    slotMinutes: 15,
  });
  /** Commits a batch to main as applyGroupChanges does: its leaves numbered, then its root computed. */
  const commit = async (added: string[]) => {
    const latest = roots.at(-1);
    const batchNo = (latest?.batchNo ?? 0) + 1;
    batches.push({ batchNo, commitments: [...added].sort() });
    const next = await nextGroupRoot(storage, groupId, latest, [], batches.at(-1)!.commitments);
    roots.push(rowFor(batchNo, next.root, next.size));
    return roots.at(-1)!;
  };
  return { storage, reads, batches, roots, leaves, commit, rowFor };
}

let counter = 0;
const commitment = () => String(1_000_003n * BigInt(++counter) + 7n);

describe("the kept group tree", () => {
  it("gives the full rebuild's root at every size, one leaf or many per batch, never reading the group again", async () => {
    const main = fakeMain("sizes");
    for (let size = 1; size <= 70; size++) {
      const row = await main.commit(size % 7 === 0 ? [commitment(), commitment(), commitment()] : [commitment()]);
      expect(row.root).toBe(groupRoot(main.leaves()));
      expect(row.size).toBe(main.leaves().length);
    }
    // Each change hashed only its own leaves, on the tree the one before it kept.
    expect(main.reads).toEqual({ full: 0, leaves: 0 });
  });

  it("after a restart, rebuilds once from main, then reads only the new leaves", async () => {
    const main = fakeMain("restart");
    for (let i = 0; i < 20; i++) await main.commit([commitment()]);
    vi.resetModules();
    const fresh = await import("../src/services/membership/group-tree.ts");
    const latest = main.roots.at(-1)!;
    expect(await fresh.nextGroupRoot(main.storage, "restart", latest, [])).toEqual({ root: latest.root, size: 20 });
    expect(main.reads).toEqual({ full: 1, leaves: 20 });
    // Another process committed two batches meanwhile: only they are read.
    main.batches.push({ batchNo: 21, commitments: [commitment()] }, { batchNo: 22, commitments: [commitment()] });
    main.roots.push(main.rowFor(21, groupRoot(main.leaves().slice(0, 21)), 21));
    main.roots.push(main.rowFor(22, groupRoot(main.leaves()), 22));
    expect(await fresh.nextGroupRoot(main.storage, "restart", main.roots.at(-1), [])).toEqual({
      root: groupRoot(main.leaves()),
      size: 22,
    });
    expect(main.reads).toEqual({ full: 1, leaves: 22 });
  });

  it("follows reserved changes, gives the same root on a retry, and continues once publication moves them", async () => {
    const main = fakeMain("reserved");
    for (let i = 0; i < 5; i++) await main.commit([commitment()]);
    const latest = main.roots.at(-1)!;
    // Reserving three changes, one by one, each on the chain before it (as queuePrivateGroupChange does).
    const reserved: ReservedLeaf[] = [];
    for (let i = 0; i < 3; i++) {
      const leaf = commitment();
      const next = await nextGroupRoot(main.storage, "reserved", latest, reserved, [leaf]);
      const expected = [...main.leaves(), ...reserved.map((change) => change.commitment), leaf];
      expect(next).toEqual({ root: groupRoot(expected), size: expected.length });
      reserved.push({ commitment: leaf, groupRoot: main.rowFor(latest.batchNo + i + 1, next.root, next.size) });
    }
    // A retry of the second: the chain checks out, its root is the reservation's.
    expect(await nextGroupRoot(main.storage, "reserved", latest, reserved)).toEqual({
      root: reserved[2]!.groupRoot.root,
      size: reserved[2]!.groupRoot.size,
    });
    // Publication moves them into main one by one, as applyReservedGroupChange does.
    for (const change of reserved) {
      const before = main.roots.at(-1)!;
      main.batches.push({ batchNo: change.groupRoot.batchNo, commitments: [change.commitment] });
      expect(await nextGroupRoot(main.storage, "reserved", before, [change])).toEqual({
        root: change.groupRoot.root,
        size: change.groupRoot.size,
      });
      main.roots.push(change.groupRoot);
    }
    await main.commit([commitment()]);
    expect(main.roots.at(-1)!.root).toBe(groupRoot(main.leaves()));
    expect(main.reads).toEqual({ full: 0, leaves: 0 });
  });

  it("after a change that did not commit, the next one replaces its leaf on the kept tree", async () => {
    const main = fakeMain("rolled-back");
    for (let i = 0; i < 4; i++) await main.commit([commitment()]);
    const latest = main.roots.at(-1)!;
    // A reservation computed, then not kept: the intake refused it, or its transaction rolled back.
    await nextGroupRoot(main.storage, "rolled-back", latest, [], [commitment()]);
    // Another change takes the same number.
    let row = await main.commit([commitment()]);
    expect(row.root).toBe(groupRoot(main.leaves()));
    expect(main.reads).toEqual({ full: 0, leaves: 0 });
    // A change of another size than the one not kept cannot replace it: the tree is rebuilt.
    await nextGroupRoot(main.storage, "rolled-back", row, [], [commitment(), commitment()]);
    row = await main.commit([commitment()]);
    expect(row.root).toBe(groupRoot(main.leaves()));
    expect(main.reads).toEqual({ full: 1, leaves: 5 });
    // A reservation another process made, which this one never saw, is checked against its root.
    const leaf = commitment();
    const elsewhere = main.rowFor(row.batchNo + 1, groupRoot([...main.leaves(), leaf]), main.leaves().length + 1);
    expect(await nextGroupRoot(main.storage, "rolled-back", row, [{ commitment: leaf, groupRoot: elsewhere }])).toEqual(
      { root: elsewhere.root, size: elsewhere.size },
    );
  });

  it("keeps its tree through a failed read of main, and reads only the new leaves once main answers", async () => {
    const main = fakeMain("transient");
    for (let i = 0; i < 10; i++) await main.commit([commitment()]);
    // Another process committed a batch; this one's first read of it fails, as on a dropped connection.
    main.batches.push({ batchNo: 11, commitments: [commitment()] });
    main.roots.push(main.rowFor(11, groupRoot(main.leaves()), 11));
    const read = main.storage.listCommitmentBatches;
    main.storage.listCommitmentBatches = async () => {
      throw new Error("connection lost");
    };
    await expect(nextGroupRoot(main.storage, "transient", main.roots.at(-1), [])).rejects.toThrow("connection lost");
    main.storage.listCommitmentBatches = read;
    expect(await nextGroupRoot(main.storage, "transient", main.roots.at(-1), [])).toEqual({
      root: groupRoot(main.leaves()),
      size: 11,
    });
    expect(main.reads).toEqual({ full: 0, leaves: 1 });
  });

  it("rebuilds when main is behind the kept tree, as after a restored database", async () => {
    const main = fakeMain("restored");
    for (let i = 0; i < 5; i++) await main.commit([commitment()]);
    await nextGroupRoot(main.storage, "restored", main.roots.at(-1), []);
    // Main is as it was one batch before: the kept tree no longer remembers that batch.
    main.batches.pop();
    main.roots.pop();
    const row = await main.commit([commitment()]);
    expect(row.root).toBe(groupRoot(main.leaves()));
    expect(main.reads.full).toBe(1);
  });

  it("refuses leaves or reservations that do not give their roots", async () => {
    const main = fakeMain("mismatch");
    for (let i = 0; i < 3; i++) await main.commit([commitment()]);
    const latest = main.roots.at(-1)!;
    const forged = { ...latest, root: groupRoot([commitment()]) };
    // Nothing kept for a forged root at the latest number: main's leaves are read and do not give it.
    await expect(nextGroupRoot(main.storage, "mismatch", forged, [])).rejects.toThrow("membership root mismatch");
    const wrong = main.rowFor(latest.batchNo + 1, latest.root, latest.size + 1);
    await expect(
      nextGroupRoot(main.storage, "mismatch", latest, [{ commitment: commitment(), groupRoot: wrong }]),
    ).rejects.toThrow("reserved membership root mismatch");
    const gap = main.rowFor(latest.batchNo + 2, latest.root, latest.size + 1);
    await expect(
      nextGroupRoot(main.storage, "mismatch", latest, [{ commitment: commitment(), groupRoot: gap }]),
    ).rejects.toThrow("pending membership chain mismatch");
    // An empty group gives the empty root.
    expect(await nextGroupRoot(main.storage, "empty", undefined, [])).toEqual({ root: "0", size: 0 });
  });
});
