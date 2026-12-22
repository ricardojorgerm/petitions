// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A tree's right edge: its last leaf, then the left neighbour at each level of that leaf's path that has one. It is
 * all that adding a leaf reads of the leaves before it, so a tree holding only its edge gives every later root the
 * whole tree would. The tree library reads a whole tree as text and has no edge of its own: the text made here
 * leaves every other node blank, and the library hashes the path from the last leaf to the root.
 */
import type { buildGroup } from "@petitions/crypto/semaphore-identity";

type Tree = ReturnType<typeof buildGroup>;

/** The right edge of `tree` as it was at `size` leaves (it may hold more since). */
export function rightEdge(tree: Tree, size: number): string[] {
  const { leaf, siblings, index } = tree.generateMerkleProof(size - 1);
  // A set bit of `index` marks a neighbour on the left: those cover only leaves before the last one.
  const left = siblings.filter((_, position) => (index >> position) & 1);
  return [leaf, ...left].map(String);
}

/** The tree of `size` leaves that has `edge`, read by `read` from the library's text. Its root is the caller's to check. */
export function treeFromEdge(read: (text: string) => Tree, size: number, edge: readonly string[]): Tree {
  const [leaf, ...left] = edge;
  if (leaf === undefined) throw new Error("the edge has no leaf");
  const levels: (string | null)[][] = [];
  let last: string | null = leaf;
  for (let width = size; width > 1; width = Math.ceil(width / 2)) {
    // The last node of an even level is a right child: its left neighbour is the next of the edge.
    const known = width % 2 === 0 ? [left.shift() ?? null, last] : [last];
    levels.push([...new Array<null>(width - known.length).fill(null), ...known]);
    last = null;
  }
  levels.push([last]);
  const tree = read(JSON.stringify(levels));
  tree.updateMember(size - 1, leaf);
  return tree;
}
