// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Where each shard should be, as a pure function of the nodes present and the copies asked for. */
import { createHash } from "node:crypto";
import { activeShards } from "../layout.ts";

/** For each shard, the nodes that should hold it, in order: the first owns it, the others hold a copy. */
export type Placement = ReadonlyMap<number, readonly string[]>;
export type PlacementRule = (nodes: readonly string[], copies: number) => Placement;

const weight = (shard: number, node: string) => createHash("sha256").update(`${shard}:${node}`).digest("hex");

/**
 * Gives every shard its `copies` highest-weighted nodes, the weight being a hash of the shard and the node
 * (highest-random-weight hashing). A node's weight for a shard does not depend on the other nodes, so a node that
 * joins takes only the shards it now ranks first for, and one that leaves passes on only its own. With fewer nodes
 * than copies, every node holds every shard.
 */
export const desiredPlacement: PlacementRule = (nodes, copies) =>
  new Map(
    activeShards.map((shard) => {
      const weighted = nodes.map((node) => ({ node, weight: weight(shard, node) }));
      weighted.sort((a, b) => (a.weight < b.weight ? 1 : -1));
      return [shard, weighted.slice(0, copies).map(({ node }) => node)];
    }),
  );
