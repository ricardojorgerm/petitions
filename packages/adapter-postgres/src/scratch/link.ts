// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The link between nodes: what one node asks of another, answered from its own memory and journal, and how a call and its answer are written. */
import type { GroupIntakeOperation, IntakeOperation } from "@petitions/core";
import { nodeBreaker, SILENT_AFTER_MS, unlessSilent } from "./breaker.ts";
import {
  decode,
  encode,
  ScratchBusy,
  ScratchCapacity,
  ScratchCopyDisagrees,
  ScratchFenced,
  type SealedBatch,
} from "./layout.ts";
import type { Outcome, ShardCopy, ShardVersion } from "./shards.ts";

/** A shard as main's registry named it when the caller read it: the node asked serves it only at that epoch. */
export interface ShardAt {
  shard: number;
  epoch: string;
}

/** For a shard's intake: above the far node's own bounds (3 s for its journal, 3 s for its holders). */
const INTAKE_DEADLINE_MS = 12_000;

/** Every call of the link, with how long the node asked has to answer it. */
const CALL_DEADLINES_MS = {
  headers: SILENT_AFTER_MS,
  takeEntries: SILENT_AFTER_MS,
  takeCopy: SILENT_AFTER_MS,
  stamp: SILENT_AFTER_MS,
  empty: SILENT_AFTER_MS,
  accept: INTAKE_DEADLINE_MS,
  find: INTAKE_DEADLINE_MS,
  pendingGroup: INTAKE_DEADLINE_MS,
  settle: INTAKE_DEADLINE_MS,
  seal: INTAKE_DEADLINE_MS,
  forgetImported: INTAKE_DEADLINE_MS,
} as const;

/** What a node does for the others. The intake calls are answered only by the shard's owner at the epoch named. */
export interface NodeCalls {
  /** The version it holds of every shard, whatever its role. */
  headers(): Promise<Map<number, ShardVersion>>;
  /** The holder's step to the owner's version (`NodeShards.takeEntries`). */
  takeEntries(shard: number, target: ShardVersion, operations: readonly IntakeOperation[]): Promise<boolean>;
  /** The copy rule (`NodeShards.takeCopy`). */
  takeCopy(shard: number, copy: ShardCopy): Promise<boolean>;
  /** Follows main to `epoch` for the shard, which it then serves or holds; answers whether it had to. */
  stamp(shard: number, epoch: bigint): Promise<boolean>;
  /** Gives up what it holds of the shard, on the operator's word, at `epoch`; answers how many operations that was. */
  empty(shard: number, epoch: bigint): Promise<number>;
  accept(at: ShardAt, operation: IntakeOperation): Promise<Outcome>;
  find(at: ShardAt, id: string): Promise<boolean>;
  pendingGroup(at: ShardAt, groupId: string): Promise<GroupIntakeOperation[]>;
  /** `ShardIntake.settle`: asked once the caller's transaction on main has ended. */
  settle(at: ShardAt): Promise<void>;
  seal(at: ShardAt, cutoff: Date): Promise<SealedBatch[]>;
  /** Forgets what main has imported, as main's replay floor now says. */
  forgetImported(): Promise<void>;
}

/** The refusals that cross the link as themselves, a subclass before its parent; any other failure does not cross. */
const REFUSALS = [
  ["capacity", ScratchCapacity],
  ["busy", ScratchBusy],
  ["fenced", ScratchFenced],
  ["disagrees", ScratchCopyDisagrees],
] as const;

type Answer = { value: unknown } | { refusal: (typeof REFUSALS)[number][0]; message: string };

/**
 * Carries one written call to a node and brings back its written answer; it fails when the node cannot be reached,
 * and may give up when `signal` aborts.
 */
export type LinkSend = (call: string, signal: AbortSignal) => Promise<string>;
/** How calls reach the node that answers at `address`. */
export type LinkTransport = (address: string) => LinkSend;

/**
 * The node `id` as another node reaches it through `send`. A node that fails to answer three times in a row is
 * paused (`nodeBreaker`), so its callers are answered `ScratchBusy` at once.
 */
export function remoteNode(id: string, send: LinkSend): NodeCalls {
  const breaker = nodeBreaker();
  const call =
    (verb: keyof NodeCalls) =>
    async (...args: unknown[]): Promise<unknown> => {
      const answer = await breaker(async () => {
        const deadline = AbortSignal.timeout(CALL_DEADLINES_MS[verb]);
        return decode(await unlessSilent(send(encode({ to: id, verb, args }), deadline), deadline)) as Answer;
      });
      if ("value" in answer) return answer.value;
      const Refusal = REFUSALS.find(([name]) => name === answer.refusal)![1];
      throw new Refusal(answer.message);
    };
  const verbs = Object.keys(CALL_DEADLINES_MS) as (keyof NodeCalls)[];
  return Object.fromEntries(verbs.map((verb) => [verb, call(verb)])) as unknown as NodeCalls;
}

/**
 * Answers one written call that arrived for the node `id`, with what `node` does for it or the refusal it gave. A
 * call meant for another node (an address that changed hands) is refused as busy; a failure that is no refusal is
 * thrown, and the caller's side counts it as no answer.
 */
export async function answerCall(id: string, node: NodeCalls, written: string): Promise<string> {
  const { to, verb, args } = decode(written) as { to: string; verb: keyof NodeCalls; args: unknown[] };
  if (to !== id) return encode({ refusal: "busy", message: "another scratch node answers at this address" });
  if (!Object.hasOwn(CALL_DEADLINES_MS, verb)) throw new Error("no such call on the scratch link");
  try {
    const answered = node[verb] as (...args: unknown[]) => Promise<unknown>;
    return encode({ value: (await answered(...args)) ?? null });
  } catch (error) {
    const refusal = REFUSALS.find(([, Refusal]) => error instanceof Refusal);
    if (!refusal) throw error;
    return encode({ refusal: refusal[0], message: (error as Error).message });
  }
}
