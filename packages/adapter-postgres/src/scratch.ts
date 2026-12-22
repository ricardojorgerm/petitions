// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Scratch: shards in memory, a journal in each node's Valkey, copies over the link. The implementation is split by concern; this module keeps the public names. */
export {
  batchDigest,
  ScratchBusy,
  ScratchCopyDisagrees,
  ScratchFenced,
  ScratchRegistryBehind,
  SCRATCH_SNAPSHOT_BUDGET_BYTES,
  scratchOperationShard,
  type SealedBatch,
  type ShardCertificate,
} from "./scratch/layout.ts";
export { ScratchSilent, unanswered } from "./scratch/breaker.ts";
export { type ScratchShardHealth } from "./scratch/intake/intake.ts";
export { type LinkTransport, type NodeCalls } from "./scratch/link.ts";
export {
  changeOwner,
  readScratchNodes,
  readScratchShards,
  setNodeDraining,
  type RegisteredNode,
  type ScratchShard,
} from "./scratch/placement/registry.ts";
export { desiredPlacement, type Placement, type PlacementRule } from "./scratch/placement/desired-placement.ts";
export { createScratchNode, type ReconcileRound, type ScratchNode } from "./scratch/placement/reconcile.ts";
export {
  checkScratchRegistry,
  discardScratchNodes,
  repairScratchRegistry,
  type ShardRepair,
} from "./scratch/placement/repair.ts";
