// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Route each call to its shard's owner, as main's registry names it at that moment: nothing is remembered between calls. */
import type { AnonymousIntake, StorageOperations } from "@petitions/core";
import type { Sql, SqlQueries } from "../../connection.ts";
import {
  membershipShard,
  ScratchBusy,
  ScratchFenced,
  scratchOperationShard,
  type SealedBatch,
  shardsHolding,
} from "../layout.ts";
import type { NodeCalls, ShardAt } from "../link.ts";
import { afterCommit, queriesOf } from "../../storage.ts";
import type { Reach } from "./own-shards.ts";
import { readShardRoutes, type ShardRoute } from "./registry.ts";

/** The durable scratch intake of a split publication: the services' intake, and what publication asks of it. */
export interface ScratchIntake extends AnonymousIntake {
  /** Every shard's sealed batches, each sealed by the owner main names for it as `storage` reads main. */
  seal(cutoff: Date, storage: StorageOperations): Promise<SealedBatch[]>;
  /** After main committed an import: every owner forgets what main now holds. */
  removeImported(): Promise<void>;
}

export function routeScratchIntake(main: Sql, reach: Reach): ScratchIntake {
  const owner = (route: ShardRoute) => reach(route.owner, route.addresses[route.owner]);
  const at = ({ shard, epoch }: ShardRoute): ShardAt => ({ shard, epoch });

  async function routeOf(queries: SqlQueries, shard: number): Promise<ShardRoute> {
    const [route] = await readShardRoutes(queries, [shard]);
    if (!route) throw new ScratchFenced("scratch shard has no owner in main's registry");
    return route;
  }

  /** The route's commit rule, once the transaction `storage` reads main through has ended: main never waits for it. */
  const settleAfterMain = (storage: StorageOperations, route: ShardRoute) =>
    afterCommit(storage, () => owner(route).settle(at(route)));

  /** Asks every route's owner, each whatever the others answer, and fails once all have answered. */
  async function everyOwner<T>(
    routes: readonly ShardRoute[],
    ask: (node: NodeCalls, shard: ShardAt) => Promise<T>,
  ): Promise<T[]> {
    const answers = await Promise.allSettled(routes.map(async (route) => ask(owner(route), at(route))));
    const failed = answers.filter((answer) => answer.status === "rejected");
    // Busy comes last, so it never hides a fence.
    if (failed.length) throw (failed.find(({ reason }) => !(reason instanceof ScratchBusy)) ?? failed[0]!).reason;
    return answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
  }

  return {
    async find(id, storage, ticketHash) {
      for (const route of await readShardRoutes(queriesOf(storage), shardsHolding(id, ticketHash)))
        if (await owner(route).find(at(route), id)) {
          await settleAfterMain(storage, route);
          return true;
        }
      return false;
    },
    async pendingGroup(groupId, storage) {
      const route = await routeOf(queriesOf(storage), membershipShard);
      const pending = await owner(route).pendingGroup(at(route), groupId);
      // A root is usable for signing only once the admission that reserves it meets the commit rule.
      if (pending.length) await settleAfterMain(storage, route);
      return pending;
    },
    async accept(operation, storage) {
      const route = await routeOf(queriesOf(storage), scratchOperationShard(operation));
      const outcome = await owner(route).accept(at(route), operation);
      // A duplicate may not be durable yet: its retry establishes the commit rule too.
      if (outcome !== "spent") await settleAfterMain(storage, route);
      return outcome;
    },
    async seal(cutoff, storage) {
      const routes = await readShardRoutes(queriesOf(storage));
      return (await everyOwner(routes, (node, shard) => node.seal(shard, cutoff))).flat();
    },
    async removeImported() {
      const routes = await readShardRoutes(main);
      const owners = new Map(routes.map((route) => [route.owner, route]));
      await everyOwner([...owners.values()], (node) => node.forgetImported());
    },
  };
}
