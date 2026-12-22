// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A node's shards: in memory, every change at once, and durable at the journal's next tick; read back at start. */
import { slotEnd, type IntakeOperation } from "@petitions/core";
import { SILENT_AFTER_MS, unlessSilent } from "./breaker.ts";
import { openValkeyJournal, type ValkeyJournal } from "./journal/valkey.ts";
import { activeShards, decode, encode, ScratchCopyDisagrees, ScratchFenced } from "./layout.ts";
import {
  emptyCopy,
  type MemoryShard,
  memoryShards,
  type Outcome,
  type ShardCopy,
  type ShardVersion,
} from "./shards.ts";

/** What the journal keeps: each change to a shard, and at the start of each list every shard's version. */
type JournalRecord =
  | { kind: "entry"; shard: number; operation: IntakeOperation }
  | { kind: "copy"; shard: number; copy: ShardCopy }
  | { kind: "stamp"; shard: number; epoch: bigint }
  | { kind: "checkpoint"; versions: ShardVersion[] };

export interface NodeShardsOptions {
  /** The node's own Valkey. */
  url: string;
  /** The public clock's slot now: the journal keeps one list per slot. */
  currentSlot(): number;
  /** Resolves once no other process uses the journal with this id. */
  claim(id: string): Promise<void>;
  budgetBytes?: number;
}

const latestSlotEnd = (operations: readonly IntakeOperation[]) =>
  Math.max(0, ...operations.map((operation) => slotEnd(operation).getTime()));

export class NodeShards {
  readonly #shards: MemoryShard[];
  readonly #journal: ValkeyJournal;
  /** For each list of the journal, the end of the latest slot of an operation in it: it goes once main has those. */
  readonly #keepUntil = new Map<number, number>();

  private constructor(shards: MemoryShard[], journal: ValkeyJournal) {
    this.#shards = shards;
    this.#journal = journal;
  }

  /** Opens the journal at `options.url` and rebuilds the shards from it. */
  static async open(options: NodeShardsOptions): Promise<NodeShards> {
    const shards = memoryShards(options.budgetBytes);
    const journal = await openValkeyJournal(options.url, {
      currentSlot: options.currentSlot,
      claim: options.claim,
      checkpoint: () => Buffer.from(encode({ kind: "checkpoint", versions: shards.map((shard) => shard.version) })),
    });
    const node = new NodeShards(shards, journal);
    for (const [slot, records] of journal.held)
      for (const record of records) node.#replay(slot, decode(Buffer.from(record).toString()) as JournalRecord);
    return node;
  }

  /** The node's id, kept in its journal. */
  get id(): string {
    return this.#journal.id;
  }

  /** Why the journal stopped, once it has: the node then serves nothing until it is started again. */
  get failure(): Error | undefined {
    return this.#journal.failure;
  }

  get skippedTicks(): number {
    return this.#journal.skippedTicks;
  }

  /** The shard as it is now. Change it only through this class, which journals each change. */
  shard(shard: number): MemoryShard {
    return this.#shards[shard]!;
  }

  headers(): Map<number, ShardVersion> {
    return new Map(this.#shards.map((shard) => [shard.shard, shard.version]));
  }

  accept(shard: number, operation: IntakeOperation): Outcome {
    return this.#journalEntry(shard, operation, this.shard(shard).accept(operation));
  }

  /** `MemoryShard.stamp`, journaled. */
  stamp(shard: number, epoch: bigint): boolean {
    const raised = this.shard(shard).stamp(epoch);
    if (raised) this.#write({ kind: "stamp", shard, epoch });
    return raised;
  }

  /** Empties the shard at `epoch`, whatever it held, and answers how many operations it held. */
  empty(shard: number, epoch: bigint): number {
    const held = this.shard(shard).copy().operations.length;
    this.#replace(shard, emptyCopy(epoch));
    return held;
  }

  /** Once a tick begun after this call is durable; `ScratchSilent` when the journal takes longer than a silent node. */
  settled(): Promise<void> {
    return unlessSilent(this.#journal.settled(), AbortSignal.timeout(SILENT_AFTER_MS));
  }

  /**
   * A holder's step to the owner's `target`: it takes `operations`, the owner's since the version before, when it
   * holds that version, whatever the shard's size. Answers, once durable, whether it holds `target` (or a later
   * version of its epoch); false, at once, means it needs the whole copy. Throws as `takeCopy` does.
   */
  async takeEntries(shard: number, target: ShardVersion, operations: readonly IntakeOperation[]): Promise<boolean> {
    const before = this.#compare(shard, target);
    if (before.epoch === target.epoch && before.count + BigInt(operations.length) === target.count)
      for (const operation of operations) this.#journalEntry(shard, operation, this.shard(shard).take(operation));
    const after = this.#compare(shard, target);
    if (after.epoch !== target.epoch || after.count < target.count) return false;
    await this.settled();
    return true;
  }

  /**
   * The copy rule: this node takes the owner's whole `copy` when its version is ahead of what it holds, and answers,
   * once durable, whether it did. Throws `ScratchFenced` when this node holds a later epoch (the sender is deposed),
   * and `ScratchCopyDisagrees` when it holds other entries at the same epoch and count.
   */
  async takeCopy(shard: number, copy: ShardCopy): Promise<boolean> {
    const held = this.#compare(shard, copy.version);
    const taken = held.epoch < copy.version.epoch || held.count < copy.version.count;
    if (taken) this.#replace(shard, copy);
    await this.settled();
    return taken;
  }

  /**
   * Forgets what main has imported through `importedThrough`, its replay floor, and deletes each list of the journal,
   * but the one written to now, that holds nothing later. Retries compaction even before main has a replay floor.
   */
  async forget(importedThrough: Date | undefined): Promise<void> {
    if (!importedThrough) return this.#journal.deleteSlots([]);
    for (const shard of this.#shards) shard.dropImported(importedThrough);
    const imported = this.#journal.slots
      .slice(0, -1)
      .filter((slot) => (this.#keepUntil.get(slot) ?? 0) <= importedThrough.getTime());
    try {
      await this.#journal.deleteSlots(imported);
    } finally {
      const retained = new Set(this.#journal.slots);
      for (const slot of imported) if (!retained.has(slot)) this.#keepUntil.delete(slot);
    }
  }

  close(): Promise<void> {
    return this.#journal.close();
  }

  /** The shard's version, once it is known that this node is not past `version`'s epoch nor holds other entries at its count. */
  #compare(shard: number, version: ShardVersion): ShardVersion {
    const held = this.shard(shard).version;
    if (held.epoch > version.epoch) throw new ScratchFenced("a later owner has written this scratch shard");
    if (held.epoch === version.epoch && held.count === version.count && held.hash !== version.hash)
      throw new ScratchCopyDisagrees(
        `scratch shard ${shard}: two nodes hold different entries at the same epoch and count`,
      );
    return held;
  }

  #replace(shard: number, copy: ShardCopy): void {
    this.shard(shard).replace(copy);
    this.#write({ kind: "copy", shard, copy }, copy.operations);
  }

  /** Journals the operation when the shard took it, and answers the shard's outcome. */
  #journalEntry(shard: number, operation: IntakeOperation, outcome: Outcome): Outcome {
    if (outcome === "accepted") this.#write({ kind: "entry", shard, operation }, [operation]);
    return outcome;
  }

  /** Journals `record`, whose list then keeps until main has `operations`. */
  #write(record: JournalRecord, operations: readonly IntakeOperation[] = []): void {
    // A failed write is the journal's failure, which `settled` and every later write report.
    void this.#journal.append(Buffer.from(encode(record))).then(
      (slot) => this.#keep(slot, operations),
      () => undefined,
    );
  }

  #keep(slot: number, operations: readonly IntakeOperation[]): void {
    this.#keepUntil.set(slot, Math.max(this.#keepUntil.get(slot) ?? 0, latestSlotEnd(operations)));
  }

  #replay(slot: number, record: JournalRecord): void {
    switch (record.kind) {
      case "entry":
        this.#keep(slot, [record.operation]);
        this.shard(record.shard).take(record.operation);
        return;
      case "copy":
        this.#keep(slot, record.copy.operations);
        this.shard(record.shard).replace(record.copy);
        return;
      case "stamp":
        this.shard(record.shard).stamp(record.epoch);
        return;
      case "checkpoint":
        for (const shard of activeShards)
          this.shard(shard).replace({ ...this.shard(shard).copy(), version: record.versions[shard]! });
    }
  }
}
