// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What the status command shows of the scratch nodes and shards, read from main alone. */
import type { Sql } from "../../connection.ts";
import { activeShards } from "../layout.ts";
import { readScratchNodes, readScratchShards, type RegisteredNode } from "./registry.ts";

/** One shard in the status: main's registry row for it, or nothing registered yet. */
export interface ScratchShardStatus {
  shard: number;
  owner: string | null;
  epoch: string | null;
  holders: string[];
  /** How many stores hold the shard: its owner and its holders. */
  copies: number;
  /** How many its owner was started to keep; null when main does not list the owner as a node. */
  copiesWanted: number | null;
}

/** One node in the status, with how many shards main lists it for. */
export interface ScratchNodeStatus extends RegisteredNode {
  owns: number;
  holds: number;
}

/** What the status command shows of the scratch nodes and shards. */
export interface ScratchStatus {
  nodes: ScratchNodeStatus[];
  /** Absent before the first publication. */
  publication: { cutoff: Date; secondsBehind: number } | undefined;
  shards: ScratchShardStatus[];
}

/** Read a consistent view of the registry without touching scratch or private payloads. */
export async function readScratchStatus(sql: Sql): Promise<ScratchStatus> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const registry = await readScratchShards(tx);
    const nodes = await readScratchNodes(tx);
    const [publication] = await tx<{ cutoff: Date; secondsBehind: number }[]>`
      select cutoff, greatest(0, floor(extract(epoch from (now() - cutoff))))::float8 as seconds_behind
      from publication_state where singleton`;

    const shards = activeShards.map((shard): ScratchShardStatus => {
      const row = registry.find((candidate) => candidate.shard === shard);
      return {
        shard,
        owner: row?.owner ?? null,
        epoch: row?.epoch ?? null,
        holders: row?.holders ?? [],
        copies: row ? 1 + row.holders.length : 0,
        copiesWanted: nodes.find((node) => node.id === row?.owner)?.copies ?? null,
      };
    });
    return {
      nodes: nodes.map((node) => ({
        ...node,
        owns: registry.filter((row) => row.owner === node.id).length,
        holds: registry.filter((row) => row.holders.includes(node.id)).length,
      })),
      publication,
      shards,
    };
  });
}
