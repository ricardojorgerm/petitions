// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A scratch shard in process memory: its operations, the keys they spent, its share of the pending budget, its version. */
import { createHash } from "node:crypto";
import { slotEnd, type GroupIntakeOperation, type IntakeOperation } from "@petitions/core";
import { toHex } from "@petitions/crypto";
import {
  activeShards,
  batchDigest,
  compareOperationIds,
  encode,
  SCRATCH_SNAPSHOT_BUDGET_BYTES,
  ScratchCapacity,
  ScratchFenced,
  type SealedBatch,
} from "./layout.ts";

export type Outcome = "accepted" | "duplicate" | "spent";

/** Which set a node holds of a shard: two nodes at the same version hold the same operations. */
export interface ShardVersion {
  epoch: bigint;
  /** Operations added since the shard began; removals after import do not count. */
  count: bigint;
  /** The hash of the previous running hash and each added operation's digest, in the order added. */
  hash: string;
}

/** The key an operation spends, if any. A shard holds one kind's keys, so they never meet another kind's. */
function spentKey(operation: IntakeOperation): Uint8Array | undefined {
  switch (operation.kind) {
    case "submission":
      return operation.ticketHash;
    case "admission":
      return operation.tokenHash;
    case "withdrawal":
      return operation.rateTag;
    case "migration":
      return undefined;
  }
}

/** A shard's whole set, as a holder takes it. */
export interface ShardCopy {
  version: ShardVersion;
  operations: IntakeOperation[];
}

const bytesOf = (operation: IntakeOperation) => Buffer.byteLength(encode(operation));

/** A shard with nothing in it at `epoch`, as one starts and as a discard leaves it. */
export const emptyCopy = (epoch = 0n): ShardCopy => ({
  version: { epoch, count: 0n, hash: "0".repeat(64) },
  operations: [],
});

export class MemoryShard {
  readonly shard: number;
  readonly capacityBytes: number;
  readonly #operations = new Map<string, IntakeOperation>();
  readonly #spent = new Set<string>();
  #bytes = 0;
  #version = emptyCopy().version;

  constructor(shard: number, capacityBytes: number) {
    this.shard = shard;
    this.capacityBytes = capacityBytes;
  }

  get version(): ShardVersion {
    return { ...this.#version };
  }

  /** The bytes its operations take of its share of the budget. */
  get bytes(): number {
    return this.#bytes;
  }

  copy(): ShardCopy {
    return { version: this.version, operations: [...this.#operations.values()] };
  }

  /** Holds `copy` in place of its own set and version, whatever their size: the owner's share is the same. */
  replace(copy: ShardCopy): void {
    for (const operation of [...this.#operations.values()]) this.#remove(operation);
    for (const operation of copy.operations) this.#add(operation);
    this.#version = { ...copy.version };
  }

  /**
   * Adds `operation` unless it is held already or its key was spent. A holder given the owner's operations in the
   * owner's order reaches the owner's version. Throws `ScratchCapacity` (answered busy) when the shard is full.
   */
  accept(operation: IntakeOperation): Outcome {
    return this.#append(operation, this.capacityBytes);
  }

  /** `accept` whatever the shard's size: for what an owner accepted already, as a holder or the journal gives it back. */
  take(operation: IntakeOperation): Outcome {
    return this.#append(operation, Infinity);
  }

  #append(operation: IntakeOperation, limitBytes: number): Outcome {
    if (this.#operations.has(operation.id)) return "duplicate";
    const key = spentKey(operation);
    if (key && this.#spent.has(toHex(key))) return "spent";
    if (this.#bytes + bytesOf(operation) > limitBytes) throw new ScratchCapacity("scratch intake is full");
    this.#add(operation);
    const { epoch, count, hash } = this.#version;
    const runningHash = createHash("sha256")
      .update(hash)
      .update(batchDigest([operation]))
      .digest("hex");
    this.#version = { epoch, count: count + 1n, hash: runningHash };
    return "accepted";
  }

  /** Raises the shard to main's `epoch` and answers whether it had to; one past it means the caller read main too early. */
  stamp(epoch: bigint): boolean {
    if (this.#version.epoch > epoch) throw new ScratchFenced("the scratch shard is past the epoch read from main");
    if (this.#version.epoch === epoch) return false;
    this.#version = { ...this.#version, epoch };
    return true;
  }

  has(id: string): boolean {
    return this.#operations.has(id);
  }

  pendingGroup(groupId: string): GroupIntakeOperation[] {
    return [...this.#operations.values()].filter(
      (operation): operation is GroupIntakeOperation =>
        (operation.kind === "admission" || operation.kind === "migration") && operation.groupId === groupId,
    );
  }

  /**
   * The operations whose slot ended by `cutoff`, sorted by id, as one batch named by its shard and digest: the same
   * operations always make the same batch. Nothing when there are none. They stay held until `dropImported`.
   */
  seal(cutoff: Date): SealedBatch | undefined {
    const ready = [...this.#operations.values()].filter((operation) => slotEnd(operation) <= cutoff);
    if (!ready.length) return undefined;
    ready.sort(compareOperationIds);
    const digest = batchDigest(ready);
    return { id: `${this.shard}:${digest}`, digest, operations: ready };
  }

  /** Forgets every operation in a slot that ended by `importedThrough`, main's replay floor; the version stays. */
  dropImported(importedThrough: Date): void {
    for (const operation of [...this.#operations.values()])
      if (slotEnd(operation) <= importedThrough) this.#remove(operation);
  }

  #add(operation: IntakeOperation): void {
    this.#operations.set(operation.id, operation);
    const key = spentKey(operation);
    if (key) this.#spent.add(toHex(key));
    this.#bytes += bytesOf(operation);
  }

  #remove(operation: IntakeOperation): void {
    this.#operations.delete(operation.id);
    const key = spentKey(operation);
    if (key) this.#spent.delete(toHex(key));
    this.#bytes -= bytesOf(operation);
  }
}

/** A node's shards, each given an equal share of the pending budget, so that together they never pass it. */
export const memoryShards = (budgetBytes = SCRATCH_SNAPSHOT_BUDGET_BYTES): MemoryShard[] =>
  activeShards.map((shard) => new MemoryShard(shard, Math.floor(budgetBytes / activeShards.length)));
