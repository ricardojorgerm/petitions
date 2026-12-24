// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Main's scratch registry: the nodes and who runs each, each shard's owner, epoch and holders, the conditional updates that change a row, and checks of it against the nodes. */
import type { Sql, SqlQueries } from "../../connection.ts";
import { activeShards, ScratchRegistryBehind } from "../layout.ts";
import type { ShardVersion } from "../shards.ts";
import { bindStorageToTransaction } from "../../storage.ts";

/**
 * One shard's row in main's registry (`scratch_shards`): the node that serves it, the epoch it serves it at, and
 * the nodes that hold everything acknowledged for it besides the owner. The holders of one owner and epoch only
 * ever leave the list: listing one starts a new epoch, so a writer of the earlier epoch cannot leave it out.
 */
export interface ScratchShard {
  shard: number;
  owner: string;
  epoch: string;
  holders: string[];
}

/** The owner and epoch a caller read: a change it makes holds only while main still names them. */
export type ShardOwnership = Pick<ScratchShard, "shard" | "owner" | "epoch">;

export async function readScratchShards(main: SqlQueries): Promise<ScratchShard[]> {
  return await main<ScratchShard[]>`
    select shard, owner, epoch::text as epoch, holders from scratch_shards order by shard`;
}

/** A shard's row with where the nodes it names answer the others; a node main does not list has no address. */
export interface ShardRoute extends ScratchShard {
  addresses: Record<string, string>;
}

/** The rows of `shards` as one statement sees them. Read under main's shared intake lock, the owner cannot change before the caller's transaction ends. */
export async function readShardRoutes(
  main: SqlQueries,
  shards: readonly number[] = activeShards,
): Promise<ShardRoute[]> {
  return await main<ShardRoute[]>`
    select shard, owner, epoch::text as epoch, holders, (
      select coalesce(jsonb_object_agg(id, host), '{}'::jsonb) from scratch_nodes
      where id = owner or id = any(holders)
    ) as addresses
    from scratch_shards where shard = any(${[...shards]}::integer[]) order by shard`;
}

/**
 * Takes `holder` off the shard's list, because it did not take a write in time. False when main no longer names
 * this owner at this epoch: the caller is deposed and must not acknowledge the write.
 */
export async function dropHolder(main: SqlQueries, at: ShardOwnership, holder: string): Promise<boolean> {
  const updated = await main`update scratch_shards set holders = array_remove(holders, ${holder})
    where shard = ${at.shard} and owner = ${at.owner} and epoch = ${at.epoch}::bigint returning shard`;
  return updated.length > 0;
}

/**
 * Lists `holder` for the shard at the next epoch. The owner's shard then follows (`NodeShards.stamp`), which refuses the
 * writers that do not know of the holder; only a copy at the new epoch counts as one. Answers the row as it now
 * stands, or nothing when main no longer names this owner at this epoch.
 */
export async function listHolder(
  main: SqlQueries,
  at: ShardOwnership,
  holder: string,
): Promise<ScratchShard | undefined> {
  const [row] = await main<ScratchShard[]>`update scratch_shards
    set holders = array_append(holders, ${holder}), epoch = epoch + 1
    where shard = ${at.shard} and owner = ${at.owner} and epoch = ${at.epoch}::bigint
      and ${holder} <> all(holders) and ${holder} <> owner
    returning shard, owner, epoch::text as epoch, holders`;
  return row;
}

/** A shard as its owner read it, and the listed holder that is to own it. */
export type ChangeOfOwner = { at: ShardOwnership; holder: string };

/**
 * The one change of owner, for every shard named, in one transaction: each `holder`, listed for its shard, becomes
 * its owner at the next epoch. Made under main's exclusive intake lock, so no acceptance is in flight across it and
 * intake pauses once however many shards change. The caller has seen each holder's copy at `at.epoch`, and the new
 * owner's shard follows afterwards (`NodeShards.stamp`). Answers the shards that changed: one whose row no longer names
 * the owner and epoch read, or no longer lists the holder, is left as it is.
 */
export async function changeOwners(main: Sql, changes: readonly ChangeOfOwner[]): Promise<number[]> {
  if (!changes.length) return [];
  return await main.begin(async (tx) => {
    await bindStorageToTransaction(tx).lockAnonymousIntake();
    const changed: number[] = [];
    for (const { at, holder } of changes) {
      const updated = await tx`update scratch_shards
        set owner = ${holder}, epoch = epoch + 1, holders = array_remove(holders, ${holder})
        where shard = ${at.shard} and owner = ${at.owner} and epoch = ${at.epoch}::bigint
          and ${holder} = any(holders) returning shard`;
      if (updated.length) changed.push(at.shard);
    }
    return changed;
  });
}

/** `changeOwners` for one shard: whether its owner changed. */
export const changeOwner = async (main: Sql, at: ShardOwnership, holder: string): Promise<boolean> =>
  (await changeOwners(main, [{ at, holder }])).length > 0;

/**
 * A node as main lists it (`scratch_nodes`): a server process and the journal it alone writes, named by the
 * journal's id. `host` is where it answers the other nodes; `copies` is the `SCRATCH_COPIES` it was started with.
 */
export interface RegisteredNode {
  id: string;
  host: string;
  copies: number;
  /** It is leaving: it is given no shard, and hands over those it has. */
  draining: boolean;
}

export async function readScratchNodes(main: SqlQueries): Promise<RegisteredNode[]> {
  return await main<RegisteredNode[]>`select id, host, copies, draining from scratch_nodes order by id`;
}

/** How long a node's process holds its lease after it was last seen. */
const LEASE_SECONDS = 10;

/**
 * Lists the node as present, not leaving, and run by the process `instance`, unless another process ran it within
 * the lease: two processes never write one journal. Answers whether it is this one's now.
 */
export async function claimScratchNode(
  main: SqlQueries,
  node: Omit<RegisteredNode, "draining">,
  instance: string,
): Promise<boolean> {
  const claimed = await main`insert into scratch_nodes ${main({ ...node, instance })}
    on conflict (id) do update set host = excluded.host, copies = excluded.copies, draining = false,
      instance = excluded.instance, seen = now()
    where scratch_nodes.instance is null or scratch_nodes.instance = excluded.instance
      or scratch_nodes.seen < now() - ${LEASE_SECONDS} * interval '1 second'
    returning id`;
  return claimed.length > 0;
}

/** Renews the process's lease on its node. False when another process has taken the node over. */
export async function renewScratchNode(main: SqlQueries, id: string, instance: string): Promise<boolean> {
  const [lease] = await main<{ held: boolean }[]>`
    with renewed as (update scratch_nodes set seen = now() where id = ${id} and instance = ${instance})
    select not exists (select 1 from scratch_nodes where id = ${id} and instance <> ${instance}) as held`;
  return lease!.held;
}

/** Gives the lease up: another process may run the node at once. */
export async function releaseScratchNode(main: SqlQueries, id: string, instance: string): Promise<void> {
  await main`update scratch_nodes set instance = null where id = ${id} and instance = ${instance}`;
}

/** Marks a listed node as leaving, or as staying after all; given an `instance`, only while that process runs it. Answers whether it did. */
export async function setNodeDraining(
  main: SqlQueries,
  id: string,
  draining: boolean,
  instance: string | null = null,
): Promise<boolean> {
  const updated = await main`update scratch_nodes set draining = ${draining}
    where id = ${id} and (${instance}::text is null or instance = ${instance}) returning id`;
  return updated.length > 0;
}

/** Takes a leaving node off the list once it owns no shard and holds none. Answers whether it is off the list now. */
export async function removeDrainedNode(main: SqlQueries, id: string): Promise<boolean> {
  await main`delete from scratch_nodes where id = ${id} and draining
    and not exists (select 1 from scratch_shards where owner = ${id} or ${id} = any(holders))`;
  return (await main`select 1 from scratch_nodes where id = ${id}`).length === 0;
}

/** Takes the nodes the operator declared gone for good off main's list, whatever they still own or hold. */
export async function removeLostNodes(main: SqlQueries, ids: readonly string[]): Promise<void> {
  await main`delete from scratch_nodes where id = any(${[...ids]}::text[])`;
}

/** The time up to which main has imported every acknowledged operation, or nothing before the first publication. */
export async function readReplayFloor(main: SqlQueries): Promise<Date | undefined> {
  const [state] = await main<{ floor: Date | null }[]>`
    select intake_replay_floor as floor from publication_state where singleton`;
  return state?.floor ?? undefined;
}

/**
 * Throws `ScratchRegistryBehind` when a node holds a shard at a later epoch than main names for it. Nodes follow
 * main, so that happens only when main went back. `observed` are the nodes' versions, read before main: an epoch main
 * gives meanwhile is then never mistaken for a restore.
 */
export async function assertScratchRegistryCurrent(
  main: SqlQueries,
  observed: readonly ReadonlyMap<number, ShardVersion>[],
): Promise<void> {
  const registered = new Map((await readScratchShards(main)).map((row) => [row.shard, BigInt(row.epoch)]));
  for (const shard of activeShards)
    if (observed.some((node) => (node.get(shard)?.epoch ?? 0n) > (registered.get(shard) ?? 0n)))
      throw new ScratchRegistryBehind(shard);
}

/**
 * A deployment's first start gives every shard to the node `id`. Does nothing once main has a registry: the nodes
 * named there keep their shards.
 */
export async function registerFirstNode(main: SqlQueries, id: string): Promise<void> {
  if ((await readScratchShards(main)).length) return;
  await main`insert into scratch_shards (shard, owner, epoch)
    select shard, ${id}, 0 from unnest(${[...activeShards]}::integer[]) as shards(shard)
    on conflict (shard) do nothing`;
}
