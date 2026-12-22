// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A process that starts makes a group's tree from the right edge saved with main's latest root, not from every leaf. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Group } from "@semaphore-protocol/group";
import type { CommitmentBatch, GroupRootRow } from "@petitions/core";
import { buildGroup, groupRoot } from "@petitions/crypto/semaphore-identity";
import { createHarness } from "@petitions/test-helpers/integration/harness";

import type { ReservedLeaf } from "../../../packages/core/src/services/membership/group-tree.ts";

type TreeModule = typeof import("../../../packages/core/src/services/membership/group-tree.ts");

/** The tree module as a process that has just started holds it: no tree kept, trees read as a server reads them. */
async function started(): Promise<TreeModule> {
  vi.resetModules();
  const tree: TreeModule = await import("../../../packages/core/src/services/membership/group-tree.ts");
  tree.buildTreesWith(async (leaves) => buildGroup(leaves), Group.import);
  return tree;
}

/** Main as the tree reads and writes it. Counts the reads that start from the first leaf. */
function fakeMain(groupId: string) {
  const batches: CommitmentBatch[] = [];
  const roots: GroupRootRow[] = [];
  const edges = new Map<number, readonly string[]>();
  const reads = { full: 0 };
  const storage = {
    getGroupRoot: async (_: string, batchNo: number) => roots.find((row) => row.batchNo === batchNo),
    groupRootEdge: async (_: string, batchNo: number) => {
      const edge = edges.get(batchNo);
      return edge && [...edge];
    },
    async listCommitmentBatches(_: string, afterBatch: number, throughBatch: number) {
      if (afterBatch === 0) reads.full++;
      return batches.filter((batch) => batch.batchNo > afterBatch && batch.batchNo <= throughBatch);
    },
    async insertGroupRoot(row: GroupRootRow, edge?: readonly string[]) {
      roots.push(row);
      edges.clear();
      if (edge) edges.set(row.batchNo, edge);
    },
  };
  const leaves = () => batches.flatMap((batch) => batch.commitments);
  /** Commits a batch as applyGroupChanges does: its leaves numbered, its root computed and written. */
  const commit = async (tree: TreeModule, added: string[]) => {
    const latest = roots.at(-1);
    const batchNo = (latest?.batchNo ?? 0) + 1;
    batches.push({ batchNo, commitments: added });
    const next = await tree.nextGroupRoot(storage, groupId, latest, [], added);
    await tree.writeGroupRoot(storage, { groupId, batchNo, ...next, slotNo: 1, slotMinutes: 15 });
    return roots.at(-1)!;
  };
  return { storage, reads, roots, edges, leaves, commit };
}

let counter = 0;
const commitment = () => String(1_000_003n * BigInt(++counter) + 7n);
const commitments = (count: number) => Array.from({ length: count }, commitment);

afterEach(() => vi.restoreAllMocks());

describe("a group's tree from its saved right edge", () => {
  it("gives the root of the whole tree at every size, starting again before each change, without reading the group", async () => {
    const main = fakeMain("every-root");
    for (let batch = 1; batch <= 150; batch++) {
      const row = await main.commit(await started(), commitments(batch % 7 === 0 ? 5 : 1));
      expect(row.root).toBe(groupRoot(main.leaves()));
      expect(row.size).toBe(main.leaves().length);
    }
    expect(main.leaves()).toHaveLength(234);
    expect(main.reads.full).toBe(0);
  });

  it("follows reserved changes after a start, and replaces a change that did not commit", async () => {
    const main = fakeMain("reserved");
    const first = await started();
    for (let batch = 0; batch < 11; batch++) await main.commit(first, commitments(1));
    const latest = main.roots.at(-1)!;
    const tree = await started();
    // Two reservations, each on the one before it, then publication moves them into main.
    const reserved: ReservedLeaf[] = [];
    for (const leaf of commitments(2)) {
      const next = await tree.nextGroupRoot(main.storage, "reserved", latest, reserved, [leaf]);
      reserved.push({
        commitment: leaf,
        groupRoot: { ...latest, batchNo: latest.batchNo + reserved.length + 1, ...next },
      });
    }
    expect(reserved[1]!.groupRoot.root).toBe(groupRoot([...main.leaves(), ...reserved.map((r) => r.commitment)]));
    // A third computed and not kept: the next change takes its number.
    await tree.nextGroupRoot(main.storage, "reserved", latest, reserved, commitments(1));
    const third = commitment();
    const next = await tree.nextGroupRoot(main.storage, "reserved", latest, reserved, [third]);
    expect(next.root).toBe(groupRoot([...main.leaves(), ...reserved.map((r) => r.commitment), third]));
    expect(main.reads.full).toBe(0);
  });

  it("does not trust an edge that does not give its root: says so, and rebuilds from every leaf", async () => {
    const main = fakeMain("wrong-edge");
    const first = await started();
    for (let batch = 0; batch < 6; batch++) await main.commit(first, commitments(1));
    const latest = main.roots.at(-1)!;
    const saved = main.edges.get(latest.batchNo)!;
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    // An edge of another tree, one cut short, and one that is not numbers.
    for (const wrong of [[commitment(), ...saved.slice(1)], saved.slice(0, -1), ["not a number"], []]) {
      main.edges.set(latest.batchNo, wrong);
      main.reads.full = 0;
      said.mockClear();
      const tree = await started();
      expect(await tree.nextGroupRoot(main.storage, "wrong-edge", latest, [])).toEqual({
        root: groupRoot(main.leaves()),
        size: 6,
      });
      expect(main.reads.full).toBe(1);
      expect(said).toHaveBeenCalledOnce();
      expect(String(said.mock.calls[0]![0])).toContain("wrong-edge");
    }
  });

  it("is written with each root in the database, kept for the newest only, and used by the next start", async () => {
    const harness = await createHarness();
    try {
      const { storage } = harness.context;
      const groupId = "members";
      const added: string[] = [];
      const change = async (core: typeof import("@petitions/core"), count: number) => {
        const leaves = commitments(count);
        added.push(...[...leaves].sort());
        await storage.insertCommitments(groupId, leaves);
        return (await core.applyGroupChanges(harness.context, groupId))!;
      };
      const restarted = async () => {
        await started();
        return import("@petitions/core");
      };
      const first = await change(await restarted(), 3);
      expect(await storage.groupRootEdge(groupId, first.batchNo)).toBeDefined();
      const second = await change(await restarted(), 2);
      expect(second.root).toBe(groupRoot(added));
      expect(await storage.groupRootEdge(groupId, first.batchNo)).toBeUndefined();
      expect(await storage.groupRootEdge(groupId, second.batchNo)).toBeDefined();
      // The saved edge spoiled in the database: the next start says so and still gives the right root.
      await harness.database.sql`update group_roots set edge = array['5', '6'] where group_id = ${groupId}`;
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const third = await change(await restarted(), 1);
      expect(third.root).toBe(groupRoot(added));
      expect(said).toHaveBeenCalledOnce();
    } finally {
      await harness.close();
    }
  });
});
