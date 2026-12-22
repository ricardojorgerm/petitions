// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The scratch value codec, shard numbering, batches and errors shared by every scratch module. */
import { createHash } from "node:crypto";
import { canonicalize, fromBase64Url, toBase64Url } from "@petitions/crypto";
import { Busy, kindOf, type IntakeOperation } from "@petitions/core";

/** Who sealed a batch: the node that served the shard, and the epoch it served it at. */
export interface ShardCertificate {
  shard: number;
  owner: string;
  epoch: string;
}
export interface SealedBatch {
  id: string;
  digest: string;
  operations: IntakeOperation[];
  certificate?: ShardCertificate;
}

/** A scratch value as text (a call on the link, a journal record): JSON, with the values it has no form for under a one-key object. */
export function encode(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
    // A date reaches a replacer already as text: its own value is read from where it sits.
    const raw = this[key];
    if (raw instanceof Uint8Array) return { $bytes: toBase64Url(raw) };
    if (raw instanceof Date) return { $date: raw.getTime() };
    if (raw instanceof Map) return { $map: [...raw] };
    if (typeof raw === "bigint") return { $bigint: String(raw) };
    return item;
  });
}

export function decode(text: string): unknown {
  return JSON.parse(text, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 1) return item;
    if ("$bytes" in item) return fromBase64Url(String(item.$bytes));
    if ("$date" in item) return new Date(Number(item.$date));
    if ("$map" in item) return new Map(item.$map as [unknown, unknown][]);
    if ("$bigint" in item) return BigInt(String(item.$bigint));
    return item;
  });
}

export const compareOperationIds = (a: IntakeOperation, b: IntakeOperation) => a.id.localeCompare(b.id, "en");
export const batchDigest = (operations: readonly IntakeOperation[]) =>
  createHash("sha256")
    .update(canonicalize(JSON.parse(encode(operations))))
    .digest("hex");
/** A passing failure: a node or its journal did not answer in time, or the shard is full (`ScratchCapacity`). */
export class ScratchBusy extends Busy {}
export class ScratchCapacity extends ScratchBusy {}
/** This writer is deposed: the shard moved on, and publication must never go past it. */
export class ScratchFenced extends Busy {}
/** Main's registry is older than a node's epoch for a shard: main was probably restored from a backup. */
export class ScratchRegistryBehind extends Error {
  constructor(shard: number) {
    super(`main's scratch registry is behind a node for shard ${shard}; see scratch:reconcile`);
  }
}
/** Two nodes hold different entries for one shard at the same epoch and count: a fault to look into, never passed. */
export class ScratchCopyDisagrees extends Busy {}

export const ticketShards = 16;
export const SCRATCH_SNAPSHOT_BUDGET_BYTES = 64 * 1024 * 1024;
export const membershipShard = ticketShards;
export const withdrawalShard = ticketShards + 1;
export const activeShards = Array.from({ length: withdrawalShard + 1 }, (_, shard) => shard);
/** How many shards there are: main's registry has a row for every shard once it holds this many. */
export const shardCount = activeShards.length;
export const submissionShard = (hash: Uint8Array) => hash[0]! >>> 4;
/** The shards that can hold an operation of each kind: one, except for a signature, which its ticket places. */
export const SHARDS_OF_KIND: Record<IntakeOperation["kind"], readonly number[]> = {
  submission: activeShards.slice(0, ticketShards),
  withdrawal: [withdrawalShard],
  admission: [membershipShard],
  migration: [membershipShard],
};
/** The shards that can hold the operation `id`: the one its ticket names, or every shard of its kind. */
export const shardsHolding = (id: string, ticketHash?: Uint8Array): readonly number[] =>
  ticketHash ? [submissionShard(ticketHash)] : SHARDS_OF_KIND[kindOf(id)];
export const scratchOperationShard = (op: IntakeOperation) =>
  op.kind === "submission" ? submissionShard(op.ticketHash) : SHARDS_OF_KIND[op.kind][0]!;
