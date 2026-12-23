// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The scratch journal in the node's own Valkey: one list per slot, one push of one block per tick, deleted with a log rewrite. */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ReplyError, Valkey } from "iovalkey";
import { ScratchBusy } from "../layout.ts";
import { decodeBlock, encodeBlock } from "./block.ts";
import { SecondTicks } from "./tick.ts";

/**
 * What Valkey must report: every write synced to its log before it answers, nothing else on disk (no snapshots,
 * no times in the log, no access times kept for eviction), and no copies or cluster of its own.
 */
const REQUIRED: Readonly<Record<string, string>> = {
  appendonly: "yes",
  appendfsync: "always",
  save: "",
  "aof-timestamp-enabled": "no",
  "maxmemory-policy": "noeviction",
  role: "master",
  connected_slaves: "0",
  cluster_enabled: "0",
};
// The caller can give up first, then retry the same operation while its original write is still in flight.
// With `appendfsync always` each push waits for the disk, and a host's storage can stall for seconds at a time;
// a timed-out push stops the journal for good, so this outlasts such stalls. Callers wait at most `SILENT_AFTER_MS`.
const COMMAND_TIMEOUT_MS = 18_500;
const REWRITE_POLL_MS = 20;
const REWRITE_TIMEOUT_MS = 60_000;

export interface JournalOptions {
  /** The slot whose list a block written now goes to, as a number that grows with time whatever the slot length. */
  currentSlot(): number;
  /** A record of everything an earlier slot's list set, which ends the first block of each list (`deleteSlots`). */
  checkpoint(): Uint8Array;
  /** Called with the journal's id before it is read; resolves once no other process writes to it. */
  claim(id: string): Promise<void>;
}

export interface ValkeyJournal {
  /** Made at the journal's first opening and kept in it: a Valkey that lost its data gets a new one. */
  readonly id: string;
  /** What the journal held when it was opened: each slot's records in the order written, oldest slot first. */
  readonly held: ReadonlyMap<number, readonly Uint8Array[]>;
  /** The slots it holds a list for, oldest first: the newest is the one written to now. */
  readonly slots: readonly number[];
  /** Resolves, with its slot, once a block holding `record` is synced to Valkey's log. */
  append(record: Uint8Array): Promise<number>;
  /** Resolves once a block pushed after this call is synced, and with it everything appended so far. */
  settled(): Promise<void>;
  /** Deletes the slots and resolves when no deleted slot remains in Valkey's live files. Retries with an empty list. */
  deleteSlots(slots: readonly number[]): Promise<void>;
  /** Whole seconds that got no block of their own because the push before ran past them. */
  readonly skippedTicks: number;
  /** Why the journal stopped for good, once it has: it is then never written again. */
  readonly failure: Error | undefined;
  close(): Promise<void>;
}

const ID_KEY = "id";
const COMPACTION_KEY = "compaction:slots";
const LIST_PREFIX = "j:";
const listOf = (slotNo: number) => `${LIST_PREFIX}${slotNo}`;

/** INFO's `name:value` lines as a map. */
const infoFields = (text: string) =>
  new Map(
    text.split("\r\n").flatMap((line) => {
      const field = /^(\w+):(.*)$/.exec(line);
      return field ? [[field[1]!, field[2]!] as const] : [];
    }),
  );

async function refuseUnlessRequired(client: Valkey): Promise<void> {
  const config = (await client.call("CONFIG", "GET", ...Object.keys(REQUIRED))) as string[];
  const reported = infoFields(await client.info("replication", "cluster"));
  for (let at = 0; at < config.length; at += 2) reported.set(config[at]!, config[at + 1]!);
  const wrong = Object.entries(REQUIRED).filter(([name, value]) => reported.get(name) !== value);
  if (wrong.length)
    throw new Error(
      `the scratch journal's Valkey must report ${wrong
        .map(([name, value]) => `${name} "${value}" (it reports "${reported.get(name) ?? "nothing"}")`)
        .join(", ")}`,
    );
}

async function readSlots(client: Valkey): Promise<{ held: Map<number, Uint8Array[]>; nextOrdinal: bigint }> {
  const slots = (await client.keys(`${LIST_PREFIX}*`)).map((key) => Number(key.slice(LIST_PREFIX.length)));
  const held = new Map<number, Uint8Array[]>();
  let nextOrdinal = 0n;
  for (const slotNo of slots.sort((a, b) => a - b)) {
    const blocks = (await client.lrangeBuffer(listOf(slotNo), 0, -1)).map(decodeBlock);
    const records = blocks.flatMap((block) => block.records);
    held.set(slotNo, records);
    for (const { ordinal } of blocks) if (ordinal >= nextOrdinal) nextOrdinal = ordinal + 1n;
  }
  return { held, nextOrdinal };
}

async function persistenceWhen(client: Valkey, deadline: AbortSignal, ready: (fields: Map<string, string>) => boolean) {
  while (!deadline.aborted) {
    const fields = infoFields(await client.info("persistence"));
    if (ready(fields)) return fields;
    await sleep(REWRITE_POLL_MS);
  }
  throw new ScratchBusy("Valkey's log rewrite did not finish in time");
}

/** False when another rewrite began between the wait and the call; any other refusal is thrown. */
function rewriteBegunMeanwhile(error: unknown): false {
  if (error instanceof Error && error.message.includes("already in progress")) return false;
  throw error;
}

/** Rewrites Valkey's log and resolves once a rewrite begun after this call has replaced its files. */
async function rewriteLog(client: Valkey): Promise<void> {
  const deadline = AbortSignal.timeout(REWRITE_TIMEOUT_MS);
  // A rewrite already running began before the caller's change: wait for it to end, then start one of ours.
  const idle = (fields: Map<string, string>) => fields.get("aof_rewrite_in_progress") === "0";
  let before = await persistenceWhen(client, deadline, idle);
  while (!(await client.bgrewriteaof().then(() => true, rewriteBegunMeanwhile)))
    before = await persistenceWhen(client, deadline, idle);
  const after = await persistenceWhen(
    client,
    deadline,
    (fields) =>
      Number(fields.get("aof_rewrites")) > Number(before.get("aof_rewrites")) &&
      idle(fields) &&
      fields.get("aof_rewrite_scheduled") === "0",
  );
  if (after.get("aof_last_bgrewrite_status") !== "ok") throw new ScratchBusy("Valkey's log rewrite failed");
}

/**
 * Opens the journal at `url` and starts its ticks. Refuses, naming each setting, a Valkey that does not run with
 * the required settings. A failed push stops the journal for good: the node is then restarted and reads it back.
 */
export async function openValkeyJournal(url: string, options: JournalOptions): Promise<ValkeyJournal> {
  // No reconnection, no queue and no resend: a push either is answered on this connection or fails the journal.
  const client = new Valkey(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    commandTimeout: COMMAND_TIMEOUT_MS,
    retryStrategy: () => null,
  });
  try {
    await client.connect();
    await refuseUnlessRequired(client);
    await client.set(ID_KEY, randomUUID(), "NX");
    const id = (await client.get(ID_KEY))!;
    await options.claim(id);
    const { held, nextOrdinal } = await readSlots(client);
    let pendingCompaction = (await client.get(COMPACTION_KEY))?.split(",").map(Number) ?? [];
    let ordinal = nextOrdinal;
    const slots = new Set(held.keys());
    let lastSlot = [...slots].at(-1);
    const ticks = new SecondTicks(async (_second, records) => {
      // Lists only ever follow one another: replay reads them in the order of their numbers.
      const slot = Math.max(options.currentSlot(), lastSlot ?? 0);
      const block = encodeBlock(ordinal, slot === lastSlot ? records : [...records, options.checkpoint()]);
      await client.rpush(listOf(slot), block).catch((error: unknown) => {
        fail(error, "journal stopped on RPUSH");
        throw error;
      });
      ordinal++;
      slots.add(slot);
      lastSlot = slot;
      return slot;
    });
    function fail(error: unknown, reason: string): void {
      ticks.fail(error, reason);
      client.disconnect();
    }
    client.on("error", (error) => fail(error, "journal stopped on connection error"));
    client.on("end", () => ticks.fail(new Error("the scratch journal's connection ended")));

    async function deleteSlots(deleted: readonly number[]): Promise<void> {
      if (ticks.failure) throw ticks.failure;
      if (!deleted.length && !pendingCompaction.length) return;
      try {
        if (deleted.length) {
          // Record the work before DEL becomes durable. After reopening, only the caller's current replay floor
          // can authorize deleting a list that is still present.
          const pending = [...new Set([...pendingCompaction, ...deleted])];
          await client.set(COMPACTION_KEY, pending.join(","));
          pendingCompaction = pending;
          await client.del(...deleted.map(listOf));
          for (const slot of deleted) slots.delete(slot);
        }
        if (pendingCompaction.some((slot) => !slots.has(slot))) await rewriteLog(client);
        await client.del(COMPACTION_KEY);
        pendingCompaction = [];
      } catch (error) {
        if (!(error instanceof ReplyError || error instanceof ScratchBusy))
          fail(error, "journal stopped during cleanup");
        throw error;
      }
    }
    // A rewrite only covers deletions made before it starts.
    let lastDeletion = Promise.resolve();
    return {
      id,
      held,
      get slots() {
        return [...slots].sort((a, b) => a - b);
      },
      append: (record) => ticks.append(record),
      settled: () => ticks.settled(),
      deleteSlots(deleted) {
        const deletion = lastDeletion.then(() => deleteSlots(deleted));
        lastDeletion = deletion.catch(() => undefined);
        return deletion;
      },
      get skippedTicks() {
        return ticks.skippedTicks;
      },
      get failure() {
        return ticks.failure;
      },
      async close() {
        await ticks.stop();
        client.disconnect();
      },
    };
  } catch (error) {
    client.disconnect();
    throw error;
  }
}
