// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** This node's scratch health, logged for the operator who asked for it. */
import type { SplitPublication } from "@petitions/adapter-postgres";

/** Logs the journal's skipped ticks, the health of the shards this node serves, and the publication timing. */
export function shardHealthLog(split: SplitPublication): () => Promise<void> {
  return async () => {
    console.log("scratch journal " + JSON.stringify({ skippedTicks: split.node.shards.skippedTicks }));
    try {
      console.log("scratch shard health " + JSON.stringify(await split.node.sampleShardHealth()));
      const publication = split.lastPublicationTiming();
      if (publication) console.log("scratch publication timing " + JSON.stringify(publication));
    } catch {
      console.warn("scratch shard health sample failed");
    }
  };
}
