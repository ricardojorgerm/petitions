// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** After main was restored from a backup older than the nodes: make its registry follow the nodes, or give what they hold up. Both are an operator's commands over the link, never run by the server. */
import type { Sql } from "../../connection.ts";
import { activeShards } from "../layout.ts";
import { type LinkTransport, remoteNode } from "../link.ts";
import { bindStorageToTransaction } from "../../storage.ts";
import { assertScratchRegistryCurrent, readScratchNodes, readScratchShards, removeLostNodes } from "./registry.ts";
import { underTransitionLock } from "./store-transition.ts";

/** Every node main lists but those declared `gone`, as `transport` reaches it, and what it holds of each shard. */
async function inspectNodes(main: Sql, transport: LinkTransport, gone: readonly string[]) {
  const listed = await readScratchNodes(main);
  const unknown = gone.find((id) => !listed.some((node) => node.id === id));
  if (unknown !== undefined) throw new Error(`main lists no scratch node ${unknown}`);
  const asked = listed.filter(({ id }) => !gone.includes(id));
  if (!asked.length) throw new Error("main lists no scratch node to call");
  return await Promise.all(
    asked.map(async ({ id, host }) => {
      if (!host) throw new Error(`scratch node ${id} has no address: start its server with SCRATCH_NODE_ADDRESS`);
      const node = remoteNode(id, transport(host));
      const headers = await node.headers().catch((cause: unknown) => {
        throw new Error(`scratch node ${id} did not answer at ${host}`, { cause });
      });
      return { id, node, headers };
    }),
  );
}

/** Throws `ScratchRegistryBehind` when a node main lists holds a shard at a later epoch than main names for it. */
export async function checkScratchRegistry(
  main: Sql,
  transport: LinkTransport,
  gone: readonly string[] = [],
): Promise<void> {
  const inspected = await inspectNodes(main, transport, gone);
  await assertScratchRegistryCurrent(
    main,
    inspected.map(({ headers }) => headers),
  );
}

/** Names `owner` for the shard at `epoch`, with no holders, whatever main named before. */
async function nameOwner(main: Sql, shard: number, owner: string, epoch: bigint): Promise<void> {
  await main.begin(async (tx) => {
    await bindStorageToTransaction(tx).lockAnonymousIntake();
    await tx`insert into scratch_shards (shard, owner, epoch) values (${shard}, ${owner}, ${String(epoch)}::bigint)
      on conflict (shard) do update set owner = excluded.owner, epoch = excluded.epoch, holders = '{}'`;
  });
}

/** A shard `repairScratchRegistry` looked at: main now follows the node named, or was left because copies disagree. */
export type ShardRepair =
  | { shard: number; outcome: "repaired"; owner: string; epoch: string; count: string; mainEpoch: string }
  | { shard: number; outcome: "copies-disagree"; epoch: string; count: string };

/**
 * Makes main's registry follow the nodes, shard by shard. Where a node holds a shard at a later epoch than main
 * names, the node with the newest copy (the highest epoch, then count) becomes the shard's owner at the next epoch,
 * with no holders: upkeep lists holders again. A shard whose newest copies hold different entries is left as it is.
 * Shards main is not behind for are not touched. The nodes `gone` are not asked, and leave main's list. Answers what it
 * did, one entry per shard it found main behind for.
 */
export async function repairScratchRegistry(
  main: Sql,
  transport: LinkTransport,
  gone: readonly string[] = [],
): Promise<ShardRepair[]> {
  const inspected = await inspectNodes(main, transport, gone);
  return underTransitionLock(main, async () => {
    const registry = new Map((await readScratchShards(main)).map((row) => [row.shard, row]));
    const repairs: ShardRepair[] = [];
    for (const shard of activeShards) {
      const registered = registry.get(shard);
      const copies = inspected
        .map(({ id, node, headers }) => ({ id, node, ...headers.get(shard)! }))
        // The node main names comes first among equal copies: they hold the same, and it changes least.
        .sort((a, b) => Number(b.id === registered?.owner) - Number(a.id === registered?.owner))
        .sort((a, b) => Number(b.epoch - a.epoch) || Number(b.count - a.count));
      const newest = copies[0];
      if (!newest || newest.epoch <= BigInt(registered?.epoch ?? 0)) continue;
      const found = { shard, epoch: String(newest.epoch), count: String(newest.count) };
      const equal = copies.filter((copy) => copy.epoch === newest.epoch && copy.count === newest.count);
      if (new Set(equal.map((copy) => copy.hash)).size > 1) {
        repairs.push({ ...found, outcome: "copies-disagree" });
        continue;
      }
      await nameOwner(main, shard, newest.id, newest.epoch + 1n);
      await newest.node.stamp(shard, newest.epoch + 1n);
      repairs.push({
        ...found,
        outcome: "repaired",
        owner: newest.id,
        epoch: String(newest.epoch + 1n),
        mainEpoch: registered?.epoch ?? "none",
      });
    }
    await removeLostNodes(main, gone);
    return repairs;
  });
}

/**
 * Gives up what every node main lists holds and resumes from main's checkpoint: every shard is emptied on every node
 * at a new epoch, above any epoch main or a node has seen, and main names for each shard its present owner, else the
 * first node. What the nodes held is lost: every operation acknowledged and not yet published. The nodes `gone` are
 * not asked, and leave main's list. Answers, per node asked, how many operations it held.
 */
export async function discardScratchNodes(
  main: Sql,
  transport: LinkTransport,
  gone: readonly string[] = [],
): Promise<{ node: string; operations: number }[]> {
  const inspected = await inspectNodes(main, transport, gone);
  return underTransitionLock(main, async () => {
    const registry = new Map((await readScratchShards(main)).map((row) => [row.shard, row]));
    const epochs = new Map<number, bigint>();
    for (const shard of activeShards) {
      const registered = registry.get(shard);
      const seen = [BigInt(registered?.epoch ?? 0), ...inspected.map(({ headers }) => headers.get(shard)!.epoch)];
      const epoch = seen.reduce((highest, one) => (one > highest ? one : highest)) + 1n;
      const owner = inspected.find(({ id }) => id === registered?.owner) ?? inspected[0]!;
      await nameOwner(main, shard, owner.id, epoch);
      epochs.set(shard, epoch);
    }
    // Asked together: a node's next journal write then takes every shard's emptying, not one write each.
    const lost = await Promise.all(
      inspected.map(async ({ id, node }) => {
        const held = await Promise.all(activeShards.map((shard) => node.empty(shard, epochs.get(shard)!)));
        return { node: id, operations: held.reduce((sum, one) => sum + one, 0) };
      }),
    );
    await removeLostNodes(main, gone);
    return lost;
  });
}
