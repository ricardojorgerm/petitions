// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** One shard's part in a node's reconcile step: what the node is to do for it, and doing it. */
import type { Sql } from "../../connection.ts";
import { ScratchFenced } from "../layout.ts";
import type { NodeShards } from "../node-shards.ts";
import type { ShardVersion } from "../shards.ts";
import type { Placement } from "./desired-placement.ts";
import type { Peers } from "./peers.ts";
import { changeOwner, type ChangeOfOwner, dropHolder, listHolder, type ScratchShard } from "./registry.ts";
import type { StepCallback } from "./store-transition.ts";

/** What a step found when it began, and what it works with. */
export interface Step {
  readonly main: Sql;
  readonly shards: NodeShards;
  /** What this node held when the step began. */
  readonly mine: ReadonlyMap<number, ShardVersion>;
  readonly peers: Peers;
  readonly desired: Placement;
  readonly onStep: StepCallback | undefined;
}

/** What came of one shard in a step, up to a failure if there was one. */
export interface ShardResult {
  shard: number;
  /** Whether this node holds the shard at a later epoch than main names. */
  behind: boolean;
  tookOver: boolean;
  /** The shard's row as this node left it, when it served the shard to the end. */
  served?: ScratchShard;
  /** The change of owner to make when another node should own the shard and is ready to. */
  handOver?: ChangeOfOwner;
  progressed: boolean;
  failures: unknown[];
}

/**
 * What the node `id` is to do for a shard of which it holds `held`: `serve` it as its owner, `take-over` its copy once
 * the owner is away, or nothing. `behind`: main names an earlier epoch, so main was restored and the shard is left alone.
 */
function partInShard(
  id: string,
  row: ScratchShard,
  held: ShardVersion | undefined,
  away: (node: string) => boolean,
): "serve" | "take-over" | "behind" | undefined {
  if ((held?.epoch ?? 0n) > BigInt(row.epoch)) return "behind";
  if (row.owner === id) return "serve";
  const current = row.holders.includes(id) && held?.epoch === BigInt(row.epoch);
  return current && away(row.owner) ? "take-over" : undefined;
}

const sameVersion = (one: ShardVersion | undefined, other: ShardVersion | undefined) =>
  one?.epoch === other?.epoch && one?.count === other?.count && one?.hash === other?.hash;

/**
 * For a shard this node owns: it follows main's epoch, the nodes that should hold the shard are listed and
 * given its whole set, and the holders no longer wanted leave once the wanted ones are listed.
 */
async function serve(step: Step, row: ScratchShard, result: ShardResult): Promise<void> {
  const { main, shards, mine, peers, desired, onStep } = step;
  shards.stamp(row.shard, BigInt(row.epoch));
  const wanted = desired.get(row.shard) ?? [];
  let listed = row;
  let complete = true;
  for (const node of wanted) {
    const holds = () => sameVersion(peers.copies.get(node)?.get(row.shard), mine.get(row.shard));
    if (node === shards.id || (listed.holders.includes(node) && holds())) continue;
    // A node that is silent and not yet away is waited for: nothing is given to it, and nobody leaves for it.
    if (!peers.copies.has(node)) {
      complete = false;
      continue;
    }
    try {
      if (!listed.holders.includes(node)) {
        const next = await listHolder(main, listed, node);
        if (!next) throw new ScratchFenced("scratch shard changed while its holder was being listed");
        // Kept even when the copy then fails: the next node is listed from here.
        listed = next;
        result.progressed = true;
        await onStep?.();
      }
      if (shards.stamp(row.shard, BigInt(listed.epoch))) await onStep?.();
      if (await peers.reach(node).takeCopy(row.shard, shards.shard(row.shard).copy())) await onStep?.();
      result.progressed = true;
    } catch (error) {
      result.failures.push(error);
      complete = false;
    }
  }
  if (complete) {
    for (const holder of listed.holders) {
      if (wanted.includes(holder) || !(await dropHolder(main, listed, holder))) continue;
      listed = { ...listed, holders: listed.holders.filter((kept) => kept !== holder) };
      result.progressed = true;
    }
    const owner = wanted[0];
    if (owner && owner !== shards.id) result.handOver = { at: listed, holder: owner };
  }
  result.served = listed;
}

async function takeOver({ main, shards, onStep }: Step, row: ScratchShard, result: ShardResult): Promise<void> {
  if (!(await changeOwner(main, row, shards.id))) return;
  shards.stamp(row.shard, BigInt(row.epoch) + 1n);
  result.tookOver = true;
  result.progressed = true;
  await onStep?.();
}

/** Plays this node's part in one shard. */
export async function playPart(step: Step, row: ScratchShard): Promise<ShardResult> {
  const part = partInShard(step.shards.id, row, step.mine.get(row.shard), step.peers.away);
  const result: ShardResult = {
    shard: row.shard,
    behind: part === "behind",
    tookOver: false,
    progressed: false,
    failures: [],
  };
  try {
    if (part === "serve") await serve(step, row, result);
    if (part === "take-over") await takeOver(step, row, result);
  } catch (error) {
    result.failures.push(error);
  }
  return result;
}

/**
 * The shards that keep a leaving node: those main still lists it for, and those it holds something of that are not
 * yet on `copies` other nodes. What main has imported is forgotten, so it holds nothing of it.
 */
export const shardsKeeping = (
  id: string,
  rows: readonly ScratchShard[],
  copies: number,
  holdsSome: (shard: number) => boolean,
): number[] =>
  rows
    .filter((row) => {
      const listedHere = row.owner === id || row.holders.includes(id);
      return listedHere || (1 + row.holders.length < copies && holdsSome(row.shard));
    })
    .map((row) => row.shard);
