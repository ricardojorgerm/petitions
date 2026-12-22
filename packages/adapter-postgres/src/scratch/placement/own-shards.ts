// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a node answers on the link: its own shards in any role, and the intake of every shard main names it the owner of. */
import type { Sql } from "../../connection.ts";
import { serveShard, type ScratchShardHealth, type ShardIntake } from "../intake/intake.ts";
import { ScratchFenced } from "../layout.ts";
import type { NodeCalls, ShardAt } from "../link.ts";
import type { NodeShards } from "../node-shards.ts";
import { holdersOverLink } from "../replication/holders.ts";
import { readReplayFloor, readShardRoutes } from "./registry.ts";

/** The node `node`, itself or another, as a node reaches it; `address` is where main says it answers. */
export type Reach = (node: string, address: string | undefined) => NodeCalls;

export interface OwnShards extends NodeCalls {
  /** The health of the shards this node has served. */
  sampleShardHealth(): Promise<ScratchShardHealth[]>;
}

export function serveOwnShards(options: {
  main: Sql;
  shards: NodeShards;
  reach: Reach;
  alert: (line: string) => void;
}): OwnShards {
  const { main, shards, reach, alert } = options;
  /** The intake of each shard this node was asked to serve, at the latest epoch it was asked for. */
  const served = new Map<number, { epoch: bigint; intake: Promise<ShardIntake> }>();

  /** Opens the shard's intake once main names this node its owner at that epoch; its shard then follows main to it. */
  async function open(at: ShardAt): Promise<ShardIntake> {
    const [route] = await readShardRoutes(main, [at.shard]);
    if (route?.owner !== shards.id || route.epoch !== at.epoch)
      throw new ScratchFenced("main does not name this node for the scratch shard at this epoch");
    const reachHolder = (holder: string) => reach(holder, route.addresses[holder]);
    const holders = holdersOverLink(main, route, route.holders, reachHolder, alert);
    const epoch = BigInt(route.epoch);
    shards.stamp(route.shard, epoch);
    return serveShard(shards, { ...route, epoch }, holders);
  }

  async function intakeAt(at: ShardAt): Promise<ShardIntake> {
    const epoch = BigInt(at.epoch);
    const current = served.get(at.shard);
    if (current?.epoch === epoch) return current.intake;
    if (current && current.epoch > epoch)
      throw new ScratchFenced("this node serves the scratch shard at a later epoch");
    const intake = open(at);
    served.set(at.shard, { epoch, intake });
    intake.catch(() => {
      if (served.get(at.shard)?.intake === intake) served.delete(at.shard);
    });
    return intake;
  }

  return {
    headers: async () => shards.headers(),
    takeEntries: (shard, target, operations) => shards.takeEntries(shard, target, operations),
    takeCopy: (shard, copy) => shards.takeCopy(shard, copy),
    stamp: async (shard, epoch) => shards.stamp(shard, epoch),
    async empty(shard, epoch) {
      const held = shards.empty(shard, epoch);
      await shards.settled();
      return held;
    },
    accept: async (at, operation) => (await intakeAt(at)).accept(operation),
    find: async (at, id) => (await intakeAt(at)).find(id),
    pendingGroup: async (at, groupId) => (await intakeAt(at)).pendingGroup(groupId),
    settle: async (at) => (await intakeAt(at)).settle(),
    seal: async (at, cutoff) => (await intakeAt(at)).seal(cutoff),
    async forgetImported() {
      await shards.forget(await readReplayFloor(main));
    },
    async sampleShardHealth() {
      const samples: ScratchShardHealth[] = [];
      for (const { intake } of served.values()) samples.push(await (await intake).sampleHealth());
      return samples;
    },
  };
}
