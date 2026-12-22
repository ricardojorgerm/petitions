// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The owner's intake of one shard at one epoch: accept, find, seal, from memory, answered once durable here and on every holder. */
import type { GroupIntakeOperation, IntakeOperation } from "@petitions/core";
import { ScratchFenced, type SealedBatch } from "../layout.ts";
import type { NodeShards } from "../node-shards.ts";
import type { ShardHolders } from "../replication/holders.ts";
import type { Outcome } from "../shards.ts";

export interface ScratchShardHealth {
  shard: number;
  queueBytes: number;
  capacityBytes: number;
  holders: number;
  reachableHolders: number;
  /** How many entries the furthest listed holder lacks; null with none that answers. */
  maxHolderLag: string | null;
}

/** One shard's intake on its owner, from memory. Scratch is outside main: it takes no part in a transaction there. */
export interface ShardIntake {
  pendingGroup(groupId: string): Promise<GroupIntakeOperation[]>;
  find(id: string): Promise<boolean>;
  accept(operation: IntakeOperation): Promise<Outcome>;
  /** The commit rule: resolves once what the shard holds now is durable here and on every listed holder. */
  settle(): Promise<void>;
  sampleHealth(): Promise<ScratchShardHealth>;
  seal(cutoff: Date): Promise<SealedBatch[]>;
}

/** The intake of `shard`, which main names `owner` the owner of at `epoch`; the node's shard has followed main there. */
export function serveShard(
  shards: NodeShards,
  at: { shard: number; owner: string; epoch: bigint },
  holders: ShardHolders,
): ShardIntake {
  const { shard, epoch } = at;
  const held = () => {
    if (shards.shard(shard).version.epoch !== epoch) throw new ScratchFenced("the scratch shard is at another epoch");
    return shards.shard(shard);
  };
  /** Accepted here and not yet handed to the holders: the next commit rule hands them over, in order. */
  const unsent: IntakeOperation[] = [];
  const settle = async () => {
    const target = held().version;
    const added = unsent.splice(0);
    await Promise.all([shards.settled(), holders.confirm(target, added, () => shards.shard(shard).copy())]);
  };

  return {
    async accept(operation) {
      held();
      const outcome = shards.accept(shard, operation);
      if (outcome === "accepted") unsent.push(operation);
      return outcome;
    },
    find: async (id) => held().has(id),
    pendingGroup: async (groupId) => held().pendingGroup(groupId),
    settle,
    async seal(cutoff) {
      const batch = held().seal(cutoff);
      // No wait for durability: main is what makes an import durable, and the journal keeps the slot until it has.
      return batch ? [{ ...batch, certificate: { shard, owner: at.owner, epoch: String(epoch) } }] : [];
    },
    async sampleHealth() {
      const { count } = shards.shard(shard).version;
      const versions = await holders.versions();
      const lags = versions.map((version) => count - version.count);
      return {
        shard,
        queueBytes: shards.shard(shard).bytes,
        capacityBytes: shards.shard(shard).capacityBytes,
        holders: holders.listed().length,
        reachableHolders: versions.length,
        maxHolderLag: lags.length ? String(lags.reduce((most, lag) => (lag > most ? lag : most))) : null,
      };
    },
  };
}
