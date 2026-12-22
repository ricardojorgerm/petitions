// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { GROUP_CHECKPOINT_BATCHES } from "../../constants.ts";
import type { GroupLeaf } from "../../rows.ts";

/** The checkpoint a reader that cached the group up to batch `since` may continue from, or undefined: it reads it all. */
export function usableCheckpoint(latestBatch: number | undefined, since: number | undefined): number | undefined {
  return latestBatch !== undefined &&
    since !== undefined &&
    since % GROUP_CHECKPOINT_BATCHES === 0 &&
    since <= latestBatch
    ? since
    : undefined;
}

const leavesThrough = (leaves: readonly GroupLeaf[], batchNo: number) => {
  let count = 0;
  while (count < leaves.length && leaves[count]!.batchNo <= batchNo) count++;
  return count;
};

/**
 * Where an answer about the group starts in its leaves (after the usable checkpoint `since`, if any), and the
 * newest checkpoint a reader may cache from it. Leaves are in batch order.
 */
export function groupSnapshot(
  leaves: readonly GroupLeaf[],
  latestBatch: number | undefined,
  since: number | undefined,
) {
  const checkpoint = latestBatch === undefined ? 0 : latestBatch - (latestBatch % GROUP_CHECKPOINT_BATCHES);
  return {
    from: since === undefined ? 0 : leavesThrough(leaves, since),
    checkpoint: { batchNo: checkpoint, leafCount: leavesThrough(leaves, checkpoint) },
  };
}
