// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A group's Merkle tree, kept in this process from one change to the next, so a change hashes only its own leaves.
 * It remembers the root at each batch since main's latest root and is used only when those roots are the ones the
 * caller's transaction sees: equal roots mean equal leaves, so a tree kept for another database, or by a change that
 * did not commit, never stands in. Otherwise it is made again: from the right edge main's latest root was written
 * with (`writeGroupRoot`), or from every leaf of main. Every root it reaches is checked.
 */
import { buildGroup, treeRoot } from "@petitions/crypto/semaphore-identity";
import { EMPTY_GROUP_ROOT } from "../../constants.ts";
import { compareSlots } from "../../dates.ts";
import type { StorageOperations } from "../../ports.ts";
import type { GroupRootRow } from "../../rows.ts";
import { rightEdge, treeFromEdge } from "./tree-edge.ts";

type Tree = ReturnType<typeof buildGroup>;
type Point = Pick<GroupRootRow, "root" | "size">;
type RootSlot = Pick<GroupRootRow, "slotNo" | "slotMinutes">;

/**
 * A new root's slot: never one ordered before the previous root's (`compareSlots`), so batch numbers and slots
 * agree even after a configuration change alters the slot's length.
 */
export function rootSlot(previous: RootSlot | undefined, slot: RootSlot): RootSlot {
  const { slotNo, slotMinutes } = previous && compareSlots(previous, slot) > 0 ? previous : slot;
  return { slotNo, slotMinutes };
}
interface Kept {
  tree: Tree;
  /** The batch the tree is at. */
  tip: number;
  /** The root at each batch from main's latest through the tip. */
  points: Map<number, Point>;
}

/** A reserved change: one leaf, giving the next root. */
export type ReservedLeaf = { commitment: string; groupRoot: GroupRootRow };

/** A family's open generations and attested groups are few; the tree used longest ago is dropped first. */
const KEPT_GROUPS = 4;
const kept = new Map<string, Kept>();
let buildTree = async (leaves: readonly string[]): Promise<Tree> => buildGroup(leaves);
/** Reads a tree from the tree library's text. Only a server has one: any other process builds from every leaf. */
let readTree: ((text: string) => Tree) | undefined;
const EMPTY: Point = { root: EMPTY_GROUP_ROOT, size: 0 };

/**
 * How a server makes its trees: `builder` from every leaf, off the thread that answers requests, and `reader`
 * from the tree library's text, which lets a tree start from a saved right edge.
 */
export function buildTreesWith(builder: typeof buildTree, reader: NonNullable<typeof readTree>): void {
  buildTree = builder;
  readTree = reader;
}

/**
 * Writes `root`, which `nextGroupRoot` has just given or checked for its group, with the tree's right edge at it:
 * the next start makes the tree from that edge instead of hashing every leaf.
 */
export async function writeGroupRoot(
  storage: Pick<StorageOperations, "insertGroupRoot">,
  root: GroupRootRow,
): Promise<void> {
  const entry = kept.get(root.groupId);
  const edge = entry && same(root, entry.points.get(root.batchNo)) ? rightEdge(entry.tree, root.size) : undefined;
  await storage.insertGroupRoot(root, edge);
}

/**
 * The tree at `latest` from the right edge written with it. Undefined when there is none, when this process
 * reads no trees, and, said loudly, when the edge does not give the root.
 */
async function treeFromSavedEdge(
  storage: Pick<StorageOperations, "groupRootEdge">,
  latest: GroupRootRow,
): Promise<Tree | undefined> {
  if (!readTree) return undefined;
  const edge = await storage.groupRootEdge(latest.groupId, latest.batchNo);
  if (!edge) return undefined;
  let fault: unknown = "it does not give the root";
  try {
    const tree = treeFromEdge(readTree, latest.size, edge);
    if (gives(tree, latest)) return tree;
  } catch (error) {
    fault = error;
  }
  console.error(
    `group ${latest.groupId}: the tree edge saved with root ${latest.batchNo} is not used; rebuilding from every leaf:`,
    fault,
  );
  return undefined;
}

/** The tree at `latest`, made without one kept: from its saved edge, or from every leaf of main. */
async function treeAt(
  storage: Pick<StorageOperations, "groupRootEdge" | "listCommitmentBatches">,
  groupId: string,
  latest: GroupRootRow | undefined,
): Promise<Tree> {
  if (!latest) return buildTree([]);
  const saved = await treeFromSavedEdge(storage, latest);
  return saved ?? buildTree(await mainLeaves(storage, groupId, 0, latest.batchNo));
}

/** Main's leaves after batch `after`, through batch `through`, in leaf order. */
export async function mainLeaves(
  storage: Pick<StorageOperations, "listCommitmentBatches">,
  groupId: string,
  after: number,
  through: number,
): Promise<string[]> {
  return (await storage.listCommitmentBatches(groupId, after, through)).flatMap((batch) => batch.commitments);
}

/**
 * The root and size once `added` joins as one more batch after main's leaves through `latest` and then the
 * `reserved` changes (the next batches after `latest`, in order), each checked against the root it
 * reserved. With nothing added, those of the last reserved change, or of `latest`. Throws when main's leaves
 * or a reservation do not give their root.
 */
export async function nextGroupRoot(
  storage: Pick<StorageOperations, "getGroupRoot" | "groupRootEdge" | "listCommitmentBatches">,
  groupId: string,
  latest: GroupRootRow | undefined,
  reserved: readonly ReservedLeaf[],
  added: readonly string[] = [],
): Promise<{ root: string; size: number }> {
  const mainBatch = latest?.batchNo ?? 0;
  reserved.forEach((change, index) => {
    if (change.groupRoot.batchNo !== mainBatch + index + 1) throw new Error("pending membership chain mismatch");
  });
  const target = mainBatch + reserved.length;
  // Taken out while in use: a concurrent change to the same group, which main's locks already prevent,
  // would rebuild its own.
  let entry = kept.get(groupId);
  kept.delete(groupId);
  let newer: string[] = [];
  try {
    if (entry && !(await usable(storage, groupId, entry, latest, reserved, added.length))) entry = undefined;
    if (entry && entry.tip < mainBatch) newer = await mainLeaves(storage, groupId, entry.tip, mainBatch);
  } catch (error) {
    // A failed read (a dropped connection) changed nothing: the tree is kept rather than rebuilt from every leaf.
    if (entry && !kept.has(groupId)) kept.set(groupId, entry);
    throw error;
  }
  if (!entry) {
    const tree = await treeAt(storage, groupId, latest);
    if (!gives(tree, latest ?? EMPTY)) throw new Error("membership root mismatch");
    entry = { tree, tip: mainBatch, points: new Map([[mainBatch, latest ?? EMPTY]]) };
  } else if (entry.tip < mainBatch) {
    append(entry.tree, newer);
    if (!gives(entry.tree, latest!)) throw new Error("membership root mismatch");
    entry.tip = mainBatch;
    entry.points.set(mainBatch, latest!);
  }
  for (const change of reserved.slice(entry.tip - mainBatch)) {
    entry.tree.addMember(change.commitment);
    if (!gives(entry.tree, change.groupRoot)) throw new Error("reserved membership root mismatch");
    entry.points.set(++entry.tip, change.groupRoot);
  }
  if (added.length > 0) {
    const from = entry.points.get(target)!.size;
    if (entry.tip === target) append(entry.tree, added);
    else added.forEach((leaf, index) => entry.tree.updateMember(from + index, leaf));
    entry.points.set((entry.tip = target + 1), { root: treeRoot(entry.tree), size: entry.tree.size });
  }
  for (const batchNo of entry.points.keys()) if (batchNo < mainBatch) entry.points.delete(batchNo);
  kept.set(groupId, entry);
  for (const id of kept.keys()) if (kept.size > KEPT_GROUPS) kept.delete(id);
  const { root, size } = entry.points.get(added.length > 0 ? entry.tip : target)!;
  return { root, size };
}

/**
 * Whether a kept tree is main's leaves through `latest` and then the `reserved` changes, or a prefix of
 * them that main or the reservations extend: a tree past them is used only when nothing is added after, or
 * when it is one batch past them and the `adding` leaves take the place of that batch's.
 */
async function usable(
  storage: Pick<StorageOperations, "getGroupRoot">,
  groupId: string,
  entry: Kept,
  latest: GroupRootRow | undefined,
  reserved: readonly ReservedLeaf[],
  adding: number,
): Promise<boolean> {
  const mainBatch = latest?.batchNo ?? 0;
  if (entry.tip < mainBatch) {
    // Main moved on without this process: the tree is a prefix of main's if its tip is main's root there.
    const stored = await storage.getGroupRoot(groupId, entry.tip);
    return stored !== undefined && same(stored, entry.points.get(entry.tip)) && gives(entry.tree, stored);
  }
  // First, so that a main behind every point kept (a restored database) is rebuilt: the points below are kept.
  if (!same(latest ?? EMPTY, entry.points.get(mainBatch))) return false;
  const past = entry.tip - mainBatch - reserved.length;
  if (adding > 0 && past > 0 && (past > 1 || entry.tree.size !== entry.points.get(entry.tip - 1)!.size + adding))
    return false;
  return reserved.every(
    (change) =>
      change.groupRoot.batchNo > entry.tip || same(change.groupRoot, entry.points.get(change.groupRoot.batchNo)),
  );
}

function append(tree: Tree, leaves: readonly string[]): void {
  if (leaves.length > 0) tree.addMembers([...leaves]);
}

function same(a: Point, b: Point | undefined): boolean {
  return b !== undefined && a.root === b.root && a.size === b.size;
}

function gives(tree: Tree, point: Point): boolean {
  return tree.size === point.size && treeRoot(tree) === point.root;
}
