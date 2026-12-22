// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** How a node becomes a shard's holder, and the lock that keeps an operator's command and the nodes' steps apart. */
import type { Sql } from "../../connection.ts";
import { ScratchFenced } from "../layout.ts";
import type { NodeCalls } from "../link.ts";
import type { NodeShards } from "../node-shards.ts";
import { whileSessionLocked } from "../../storage.ts";
import { listHolder, type ScratchShard } from "./registry.ts";

/** Called after each step of a change that left something durable, so a caller can report it, or a test stop there. */
export type StepCallback = () => void | Promise<void>;

/**
 * Makes the node `holder` (reached as `destination`) a holder of the shard `source` owns, with the whole set the
 * owner holds now, and answers the shard's row as main then has it. Each step can be repeated: one already listed is
 * only brought up to date.
 */
export async function holdShard(
  main: Sql,
  source: NodeShards,
  destination: Pick<NodeCalls, "takeCopy">,
  row: ScratchShard,
  holder: string,
  onStep?: StepCallback,
): Promise<ScratchShard> {
  let listed = row;
  if (!row.holders.includes(holder)) {
    const next = await listHolder(main, row, holder);
    if (!next) throw new ScratchFenced("scratch shard changed while its holder was being listed");
    listed = next;
    await onStep?.();
  }
  if (source.stamp(row.shard, BigInt(listed.epoch))) await onStep?.();
  if (await destination.takeCopy(row.shard, source.shard(row.shard).copy())) await onStep?.();
  return listed;
}

/**
 * Runs a node's step unless an operator's command is changing the nodes; nothing is answered then. Steps of several
 * nodes run side by side: each changes main only by updates that hold while main names the owner and epoch it read.
 */
export const whenNoCommandRuns = <T>(main: Sql, step: () => Promise<T>): Promise<{ value: T } | undefined> =>
  whileSessionLocked(main, { name: "scratch-handoff", hold: "shared" }, async () => ({ value: await step() }));

/** Runs an operator's command on the nodes alone: refused while a node's step or another command runs. */
export async function underTransitionLock<T>(main: Sql, change: () => Promise<T>): Promise<T> {
  const lock = { name: "scratch-handoff", hold: "alone" } as const;
  const done = await whileSessionLocked(main, lock, async () => ({ value: await change() }));
  if (!done) throw new ScratchFenced("a scratch node's step or another scratch command is running");
  return done.value;
}
