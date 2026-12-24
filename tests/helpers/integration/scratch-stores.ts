// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Each store pairs a scratch node with a Valkey journal behind a relay the test can interrupt.
 * The nodes communicate inside the test process (node 0). By default the lowest-numbered nodes hold shards
 * until the test assigns them. Setting holders sets the copy count for every shard. With `placement: "hashed"`,
 * the nodes use the server placement rule.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Valkey } from "iovalkey";
import { onTestFinished } from "vitest";
import { sha256, toHex } from "@petitions/crypto";
import { signMigration } from "@petitions/crypto/semaphore-identity";
import { migrate, type IntakeOperation, type SiteConfigInput } from "@petitions/core";
import { createSplitPublication } from "../../../packages/adapter-postgres/src/publication.ts";
import {
  changeOwner,
  createScratchNode,
  discardScratchNodes,
  type PlacementRule,
  readScratchNodes,
  readScratchShards,
  repairScratchRegistry,
  ScratchBusy,
  ScratchCopyDisagrees,
  ScratchFenced,
  ScratchRegistryBehind,
  scratchOperationShard,
  type ScratchNode,
} from "../../../packages/adapter-postgres/src/scratch.ts";
import { activeShards } from "../../../packages/adapter-postgres/src/scratch/layout.ts";
import type { NodeCalls, ShardAt } from "../../../packages/adapter-postgres/src/scratch/link.ts";
import {
  assertScratchRegistryCurrent,
  readShardRoutes,
} from "../../../packages/adapter-postgres/src/scratch/placement/registry.ts";
import {
  prepareSignature,
  publish,
  registerMember,
  renew,
  submitBody,
  withdraw,
  type PreparedSignature,
} from "./actors.ts";
import { createHarness, type TestHarness } from "./harness.ts";
import { openRelay } from "./scratch-relay.ts";
import { hangJournal, hasScratchJournals, leaseScratchJournal, linkInProcess } from "./scratch.ts";

/** Whether `count` nodes can run: each takes one of the test Valkey's fifteen databases. */
export const hasScratchStores = (count: number) => hasScratchJournals && count < 16;

/** What the publisher's failure says when the test broke main (`breakMain`). */
export const MAIN_BROKEN = "main refuses this publication (injected by the test)";
/** What the publisher's failure says when the test lost its clean-up (`loseNextCleanUp`). */
export const CLEAN_UP_LOST = "the publisher died before cleaning the stores (injected by the test)";

/** Why a store gave no answer: `busy` to try again later, `fenced` when it no longer owns the shard, `disagrees` when two copies differ. */
export type Refusal = "busy" | "fenced" | "disagrees";
export type Acceptance = "accepted" | "duplicate" | "spent" | Refusal;
/** Whether a store holds an operation, or why it cannot say. */
export type Knowledge = boolean | Refusal;
/** What a signer is told: `ok`, `busy` (try again), or the error code of a refusal. */
export type Answer = "ok" | "busy" | (string & {});
/** `stopped`: the test killed the command after the step it named. `done`: it ran to its end. */
export type Progress = "done" | "stopped";

export interface Signature {
  readonly body: PreparedSignature["body"];
  /** The shard its ticket belongs to. */
  readonly shard: number;
  /** What the public log lists for it (hex). */
  readonly logged: string;
}

/** A writer: this process, or one that sends to the owners main named at an earlier moment. */
export interface Writer {
  accept(operation: IntakeOperation): Promise<Acceptance>;
  knows(operation: IntakeOperation): Promise<Knowledge>;
}

/** Main's registry of who owns each shard, as a backup holds it. */
export type RegistryBackup = Readonly<Record<string, string>>;

export interface ScratchStores extends Writer {
  readonly harness: TestHarness;

  /** A signature for the test's petition, with its ticket on `shard` when one is named. */
  sign(name: string, shard?: number): Promise<Signature>;
  /** Sends a signature as a signer's browser does. Sending the same one again is the exact retry. */
  submit(signature: Signature): Promise<Answer>;
  /** The test's signer withdraws from the test's petition. */
  withdraw(): Promise<Answer>;
  /** The members' group opens a new generation and the test's signer moves to it. */
  moveToNewGeneration(): Promise<Answer>;
  /** As `accept`, with store 0 restarted with room for only `roomBytes` more in each shard than its fullest holds. */
  acceptWithRoom(operation: IntakeOperation, roomBytes: number): Promise<Acceptance>;
  /** A writer that keeps this moment's view of who owns what, as a request does that read main just before a change. */
  writerAsOfNow(): Promise<Writer>;

  /** Says `shard` should be on store `owner`, with copies on the `holders` when given; the nodes then make it so. */
  place(shard: number, owner: number, holders?: readonly number[]): Promise<void>;
  ownerOf(shard: number): Promise<number>;
  /** The stores main lists for the shard: its owner, then its holders. */
  storesOf(shard: number): Promise<number[]>;
  /**
   * Says `shard` should be on store `to`; the nodes then move it. `stopAfter` kills them after that many of their
   * steps; calling again resumes.
   */
  move(shard: number, to: number, kill?: { stopAfter: number }): Promise<Progress>;
  /**
   * The operator drains node `node`: it hands over what it has and leaves main's list, and its process stays up.
   * `stopAfter` kills it after that many of its steps; calling again resumes.
   */
  drain(node: number, kill?: { stopAfter: number }): Promise<Progress>;
  /**
   * A node starts on store `node`: a new one joining, or one that left or was lost coming back. With `unreachable`
   * it was given no address the others could reach it at.
   */
  start(node: number, how?: { unreachable: true }): Promise<void>;
  /**
   * Node `node` is told to stop, as by a signal: it leaves as in `drain`, and then its process is gone. `kept` when it
   * was the only node and so keeps its shards. `until` is when it stops waiting: `waiting` when it had not left by then.
   */
  stop(node: number, until?: AbortSignal): Promise<"left" | "kept" | "waiting">;
  /** Whether main lists the node. */
  isListed(node: number): Promise<boolean>;
  /** The operator changes how many copies are asked for, and every node starts again with it. */
  askForCopies(copies: number): Promise<void>;
  /** The nodes reconcile until none finds anything to do: copies catch up, shards go where they should be, and copies main no longer needs are emptied. */
  maintain(): Promise<void>;
  /** Whether this process says it is ready for signatures: its node's journal serves. */
  ready(): Promise<boolean>;
  /** This process starts again on its journal: `ready`, or `main-behind` when its node holds a shard at a later epoch than main names. */
  restart(): Promise<"ready" | "main-behind">;

  /** The store stops answering: connections to its node and its journal are refused, and the node stops. */
  kill(store: number): Promise<void>;
  /** The store answers nothing: connections to its node and its journal stay open and hang. */
  silence(store: number): void;
  revive(store: number): Promise<void>;
  /** The shard's owner stops serving it, until the returned function is called. */
  hang(shard: number): Promise<() => Promise<void>>;
  /** Every node reconciles once at time `now` (milliseconds); whether one took a shard over. */
  watch(now: number): Promise<boolean>;
  /** As `watch`, with every node stepping at the same moment, as servers whose timers coincide do. */
  watchTogether(now: number): Promise<boolean>;
  /** `holder` takes the shard over from its owner. */
  depose(shard: number, holder: number): Promise<void>;
  /** Each of `holders` tries to take the shard over from the same owner at the same moment; answers those that did. */
  raceToTakeOver(shard: number, holders: readonly number[]): Promise<number[]>;
  /** Reads the shard for its holders now; the returned function delivers that image to them, however late. */
  copyLate(shard: number): Promise<() => Promise<void>>;
  /** How many stores main lists for the shard: its owner and its holders. */
  copiesOf(shard: number): Promise<number>;
  /** `holder`'s copy of the shard comes to hold other text than its owner's, at the same epoch and revision. */
  corruptCopy(shard: number, holder: number): Promise<void>;
  /** The faults the operator was told of, in order. */
  alerts(): readonly string[];
  /** The store's journal is lost whole, and its node starts again on the empty one: a new node at the old address. */
  loseJournal(store: number): Promise<void>;
  /** The slots whose list the store's journal holds now, in order. */
  journalSlots(store: number): Promise<number[]>;

  /** The next slot closes and the publisher runs. A store's refusal is answered; other failures throw. */
  publish(): Promise<"published" | Refusal>;
  /** Main refuses every publication with `MAIN_BROKEN`, until the returned function is called. */
  breakMain(): Promise<() => Promise<void>>;
  /** The next publication fails with `CLEAN_UP_LOST` once main has committed, before any store is cleaned. */
  loseNextCleanUp(): void;
  /** Runs `work` once the next publication has sealed the closed slot, before it locks main; answers what it answered. */
  whilePublicationPrepares<T>(work: () => Promise<T>): Promise<T>;

  /** How many of the test's signatures main holds. */
  published(): Promise<number>;
  /** How many withdrawals main holds for the test's petition. */
  withdrawals(): Promise<number>;
  /** Whether main holds the test's signer in the group's new generation. */
  inNewGeneration(): Promise<boolean>;
  /** What the public log lists for the test's signatures, in its order (hex). */
  logOrder(): Promise<string[]>;
  /** The public clock: the time up to which main is complete. */
  clock(): Promise<Date>;
  /** The ids of the operations a store holds, in any role. */
  holds(store: number): Promise<string[]>;
  backUpRegistry(): Promise<RegistryBackup>;
  restoreRegistry(backup: RegistryBackup): Promise<void>;
  /** Whether these stores alone show that main's registry is older than they are. */
  mainIsBehind(stores: readonly number[]): Promise<boolean>;
  /** The operator's repair of a restored main: it follows the stores. Answers the shards it changed. */
  repair(): Promise<number[]>;
  /** The operator gives up what the stores hold. Answers how many operations were lost. */
  discard(): Promise<number>;
}

/** A signature that was never proved, for what a store does with one: its ticket is on `shard`. */
export function operationOn(shard: number, id: string): Extract<IntakeOperation, { kind: "submission" }> {
  return {
    kind: "submission",
    id,
    slotNo: 1,
    slotMinutes: 15,
    ticketHash: Uint8Array.of(shard << 4, ...new TextEncoder().encode(id)),
    epochId: "ticket-epoch",
    ciphertextHash: Uint8Array.of(1),
    row: {
      id: randomUUID(),
      petitionId: "petition",
      versionHash: Uint8Array.of(1),
      ciphertext: new Uint8Array(64),
      sealedStatement: Uint8Array.of(1),
      submissionHash: Uint8Array.of(shard),
      exportNo: null,
      receivedDay: "2026-01-01",
    },
  };
}

/** The members' group after its first renewal. */
const NEW_GENERATION = "members.2";
const REGISTRY_TABLE = "scratch_shards";

const shardOfTicket = async (token: Uint8Array) => (await sha256(token))[0]! >>> 4;

/** The call's result, or the refusal a store gave; any other failure is thrown. */
async function orRefusal<Value>(call: Promise<Value>): Promise<Value | Refusal> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ScratchFenced) return "fenced";
    if (error instanceof ScratchBusy) return "busy";
    if (error instanceof ScratchCopyDisagrees) return "disagrees";
    throw error;
  }
}

/** Runs a command whose steps call `step`, and kills it by failing the step the test named and every later one. */
async function killable(
  kill: { stopAfter: number } | undefined,
  command: (step: () => void) => Promise<unknown>,
): Promise<Progress> {
  const killed = new Error("the test killed the command");
  let steps = 0;
  try {
    await command(() => {
      if (kill && ++steps >= kill.stopAfter) throw killed;
    });
    return "done";
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error];
    if (errors.every((one) => one === killed)) return "stopped";
    throw error;
  }
}

export async function withScratchStores(
  count: number,
  options: {
    config?: Partial<SiteConfigInput>;
    copies?: number;
    nodes?: number;
    placement?: "hashed";
    /** The pending budget each node's shards share, in place of the server's. */
    budgetBytes?: number;
  } = {},
): Promise<ScratchStores> {
  if (!hasScratchStores(count)) throw new Error(`this test needs ${count} scratch journals`);
  const harness = await createHarness(options.config);
  onTestFinished(() => harness.close());
  // A test that ends while it waits for journals stops waiting, and gives back those it took.
  const ended = new AbortController();
  const leased = Array.from({ length: count }, () => leaseScratchJournal(ended.signal));
  onTestFinished(async () => {
    ended.abort();
    await Promise.all(leased.map((lease) => lease.then(({ release }) => release()).catch(() => undefined)));
  });
  const journals = await Promise.all(leased);
  const relays = await Promise.all(journals.map(({ url }) => openRelay(url)));
  /** The nodes whose process is up, by store. Node 0 is the backend's own. */
  const running = new Map<number, ScratchNode>();
  /** Each store's node as last started: what it held is read there, after it stopped too. */
  const last = new Map<number, ScratchNode>();
  // Before the two above (the last registered runs first): the nodes give their leases back in main, and a journal
  // is emptied once its node is gone.
  onTestFinished(async () => {
    await Promise.all([...running.values()].map((node) => node.close().catch(() => undefined)));
    await Promise.all(relays.map((relay) => relay.close()));
  });

  const main = harness.database.sql;
  const idOf = (index: number) => last.get(index)?.id;
  const indexOf = (id: string) => [...last].find(([, node]) => node.id === id)?.[0] ?? -1;

  // How many copies the nodes keep of every shard: the test's number, or from the next upkeep on what it asked for by
  // naming a shard's holders.
  let copies = options.copies ?? 1;
  let copiesFromNextUpkeep = copies;
  const alerts: string[] = [];
  const alert = (line: string) => alerts.push(line);

  /** Where the test said each shard should be: its owner's store, then its holders'. */
  const saidPlaces = new Map<number, readonly number[]>();
  const placeAsTheTestSaid: PlacementRule = (present, wanted) => {
    const byStore = [...last.keys()].sort((a, b) => a - b).map(idOf);
    const here = (id: string | undefined): id is string => id !== undefined && present.includes(id);
    return new Map(
      activeShards.map((shard) => {
        const said = (saidPlaces.get(shard) ?? []).map(idOf).filter(here);
        return [shard, said.length ? said : byStore.filter(here).slice(0, wanted)];
      }),
    );
  };
  const place = options.placement === "hashed" ? {} : { place: placeAsTheTestSaid };
  /** What a node's steps call: the test's way to kill it. */
  const stepOf = new Map<number, () => void>();
  const link = linkInProcess();
  const addressOf = (index: number) => `store-${index}`;
  const node = (index: number, budgetBytes = options.budgetBytes) => ({
    main,
    journal: relays[index]!.url,
    context: harness.context,
    address: addressOf(index),
    transport: link.transport,
    copies,
    alert,
    ...place,
    onStep: () => stepOf.get(index)?.(),
    ...(budgetBytes ? { budgetBytes } : {}),
  });
  const started = (index: number, one: ScratchNode) => {
    link.listen(addressOf(index), one);
    running.set(index, one);
    last.set(index, one);
  };

  async function startBackend(budgetBytes?: number) {
    const split = await createSplitPublication(node(0, budgetBytes));
    started(0, split.node);
    return split;
  }
  let backend = await startBackend();
  /** The stores the test stopped from answering: their nodes do nothing meanwhile. */
  const down = new Set<number>();
  async function start(index: number, how?: { unreachable: true }): Promise<void> {
    const address = how?.unreachable ? "" : addressOf(index);
    started(index, await createScratchNode({ ...node(index), address }));
  }
  for (let index = 1; index < (options.nodes ?? count); index++) await start(index);
  const up = () => [...running].filter(([index]) => !down.has(index)).sort(([a], [b]) => a - b);

  /** Every node reconciles in turn, until a turn in which none finds anything to do. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 12; turn++) {
      let progressed = false;
      for (const [, one] of up()) progressed = (await one.reconcile()).progressed || progressed;
      if (!progressed) break;
    }
  }
  /** Runs `command` with `kill` on the steps of the nodes named, or of every node. */
  const killing = (kill: { stopAfter: number } | undefined, command: () => Promise<unknown>, only?: number) =>
    killable(kill, async (step) => {
      for (const index of only === undefined ? relays.keys() : [only]) stepOf.set(index, step);
      try {
        await command();
      } finally {
        stepOf.clear();
      }
    });
  /** Node `index` leaves, while the other nodes go on reconciling as they would. */
  async function leave(index: number, until?: AbortSignal): Promise<"left" | "kept" | "waiting"> {
    let leaving = true;
    const others = (async () => {
      while (leaving) {
        for (const [other, one] of up()) if (other !== index) await one.reconcile().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    try {
      return await running.get(index)!.leave(until);
    } finally {
      leaving = false;
      await others;
    }
  }
  const { storage } = harness.context;
  /** This process, as a request reaches it: the owner is read from main under the shared intake lock. */
  const writer: Writer = {
    accept: (operation) =>
      orRefusal(
        storage.transaction(async (transaction) => {
          await transaction.lockAnonymousIntakeShared();
          return backend.intake.accept(operation, transaction);
        }),
      ),
    knows: (operation) =>
      orRefusal(
        backend.intake.find(operation.id, storage, operation.kind === "submission" ? operation.ticketHash : undefined),
      ),
  };
  /** A writer that sends to each shard's owner, at its epoch, as main names them now. */
  async function writerAsOfNow(): Promise<Writer> {
    const routes = await readShardRoutes(main);
    const askOwner = <Value>(operation: IntakeOperation, ask: (node: NodeCalls, at: ShardAt) => Promise<Value>) => {
      const { shard, epoch, owner, addresses } = routes[scratchOperationShard(operation)]!;
      return orRefusal(ask(backend.node.reach(owner, addresses[owner]), { shard, epoch }));
    };
    return {
      accept: (operation) => askOwner(operation, (node, at) => node.accept(at, operation)),
      knows: (operation) => askOwner(operation, (node, at) => node.find(at, operation.id)),
    };
  }

  /** Who serves each shard, as main records it now. */
  async function placementOf(shard: number) {
    const placed = (await readScratchShards(main)).find((row) => row.shard === shard);
    if (!placed) throw new Error(`main's registry has no row for shard ${shard}`);
    return { ...placed, ownerStore: indexOf(placed.owner) };
  }
  /** Node `index`'s process starts on its journal, node 0's as this process, with `budgetBytes` when given. */
  async function startOn(index: number, budgetBytes?: number): Promise<void> {
    if (index !== 0) return start(index);
    backend = await startBackend(budgetBytes);
    if (petition) harness.context.intake = backend.intake;
  }
  /** Node `index`'s process starts again on its journal, stopped first if it runs. */
  async function restartNode(index: number, budgetBytes?: number): Promise<void> {
    await running.get(index)?.close();
    await startOn(index, budgetBytes);
  }
  /** This process starts again on its journal and takes its first step. */
  async function restart(budgetBytes?: number): Promise<"ready" | "main-behind"> {
    await restartNode(0, budgetBytes);
    const told = alerts.length;
    await backend.node.reconcile();
    return alerts.slice(told).some((line) => line.startsWith("scratch-registry-behind ")) ? "main-behind" : "ready";
  }

  async function restartNodes(): Promise<void> {
    for (const index of [...running.keys()]) await restartNode(index);
  }
  /** The store's node answers nothing, nor does its journal: what is sent waits, or its sender gives up. */
  function silence(store: number): void {
    down.add(store);
    relays[store]!.silence();
    link.silence(addressOf(store));
  }

  /** The store answers again. A node whose journal stopped is restarted, as its server would be, and reads it back. */
  async function revive(store: number): Promise<void> {
    await relays[store]!.heal();
    link.heal(addressOf(store));
    down.delete(store);
    const one = running.get(store);
    if (one?.serves()) link.listen(addressOf(store), one);
    else if (one) await restartNode(store);
  }

  // The test's petition and signer, made on first use; the signatures counted are those after `baseline`.
  let petition:
    | Promise<{
        target: Awaited<ReturnType<typeof publish>>;
        signer: Awaited<ReturnType<typeof registerMember>>;
        baseline: number;
      }>
    | undefined;
  const signing = () =>
    (petition ??= (async () => {
      const author = await registerMember(harness);
      const signer = await registerMember(harness);
      await registerMember(harness);
      await harness.closeSlot();
      const target = await publish(harness, author, { slug: `scratch-${randomUUID().slice(0, 8)}` });
      await harness.closeSlot();
      await backend.publish(harness.context);
      harness.context.intake = backend.intake;
      return { target, signer, baseline: await harness.database.countSubmissions(target.petitionId) };
    })());

  return {
    harness,
    ...writer,

    async sign(name, shard) {
      const { target, signer } = await signing();
      const prepared = await prepareSignature(
        harness,
        signer,
        target,
        { fullName: name },
        undefined,
        shard === undefined ? undefined : async (token) => (await shardOfTicket(token)) === shard,
      );
      return {
        body: prepared.body,
        shard: await shardOfTicket(prepared.ticket.token),
        logged: toHex(prepared.sealed.ciphertextHash),
      };
    },
    async submit(signature) {
      const answer = await orRefusal(submitBody(harness, signature.body));
      if (typeof answer === "string") return "busy";
      return answer.ok ? "ok" : answer.error;
    },
    async withdraw() {
      const { target, signer } = await signing();
      const answer = await orRefusal(withdraw(harness, signer, target).then(({ result }) => result));
      if (typeof answer === "string") return "busy";
      return answer.ok ? "ok" : answer.error;
    },
    async moveToNewGeneration() {
      const { signer } = await signing();
      const opened = await renew(harness, { overlapDays: 365 });
      if (!opened.ok) return opened.error;
      const answer = await orRefusal(
        migrate(harness.context, {
          groupId: NEW_GENERATION,
          commitment: signer.commitment,
          migration: await signMigration(signer.identitySecret, NEW_GENERATION),
        }),
      );
      if (typeof answer === "string") return "busy";
      return answer.ok ? "ok" : answer.error;
    },
    async acceptWithRoom(operation, roomBytes) {
      const fullest = Math.max(...activeShards.map((shard) => backend.node.shards.shard(shard).bytes));
      await restart((fullest + roomBytes) * activeShards.length);
      try {
        return await writer.accept(operation);
      } finally {
        await restart();
      }
    },
    writerAsOfNow,

    async place(shard, owner, holders) {
      saidPlaces.set(shard, [owner, ...(holders ?? [])]);
      copiesFromNextUpkeep = Math.max(copiesFromNextUpkeep, 1 + (holders?.length ?? 0));
      await settle();
    },
    ownerOf: async (shard) => (await placementOf(shard)).ownerStore,
    async storesOf(shard) {
      const { owner, holders } = await placementOf(shard);
      return [owner, ...holders].map(indexOf);
    },
    async move(shard, to, kill) {
      saidPlaces.set(shard, [to]);
      return killing(kill, settle);
    },
    drain: (index, kill) => killing(kill, () => leave(index), index),
    start,
    async stop(index, until) {
      const outcome = await leave(index, until);
      await running.get(index)!.close();
      running.delete(index);
      link.close(addressOf(index));
      return outcome;
    },
    isListed: async (index) => (await readScratchNodes(main)).some(({ id }) => id === idOf(index)),
    async askForCopies(asked) {
      copies = asked;
      copiesFromNextUpkeep = asked;
      await restartNodes();
    },
    async maintain() {
      if (copiesFromNextUpkeep > copies) {
        copies = copiesFromNextUpkeep;
        await restartNodes();
      }
      await settle();
    },
    ready: async () => backend.node.serves(),
    restart: () => restart(),

    async kill(store) {
      down.add(store);
      link.close(addressOf(store));
      await relays[store]!.kill();
      while (running.get(store)?.serves()) await sleep(10);
    },
    silence,
    revive,
    async hang(shard) {
      const owner = (await placementOf(shard)).ownerStore;
      silence(owner);
      await hangJournal(relays[owner]!);
      return () => revive(owner);
    },
    async watch(now) {
      let tookOver = false;
      for (const [, one] of up()) tookOver = (await one.reconcile(now)).tookOver.length > 0 || tookOver;
      return tookOver;
    },
    async watchTogether(now) {
      const rounds = await Promise.all(up().map(([, one]) => one.reconcile(now)));
      return rounds.some((round) => round.tookOver.length > 0);
    },
    async depose(shard, holder) {
      const placed = await placementOf(shard);
      if (!(await changeOwner(main, placed, idOf(holder)!))) throw new Error(`store ${holder} is not a holder`);
      running.get(holder)!.shards.stamp(shard, BigInt(placed.epoch) + 1n);
    },
    async raceToTakeOver(shard, holders) {
      const placed = await placementOf(shard);
      const won = await Promise.all(holders.map((holder) => changeOwner(main, placed, idOf(holder)!)));
      const winners = holders.filter((_, index) => won[index]);
      for (const winner of winners) running.get(winner)!.shards.stamp(shard, BigInt(placed.epoch) + 1n);
      return winners;
    },
    async copyLate(shard) {
      const { ownerStore, holders } = await placementOf(shard);
      const image = running.get(ownerStore)!.shards.shard(shard).copy();
      return async () => {
        // A holder keeps a copy newer than the one arriving: what it holds afterwards is what the test reads.
        await Promise.all(holders.map((holder) => running.get(indexOf(holder))!.shards.takeCopy(shard, image)));
      };
    },

    copiesOf: async (shard) => 1 + (await placementOf(shard)).holders.length,
    async corruptCopy(shard, holder) {
      const copy = running.get(holder)!.shards.shard(shard).copy();
      const [changed, ...kept] = copy.operations;
      const other = { ...changed!, id: `${changed!.id} ` };
      running
        .get(holder)!
        .shards.shard(shard)
        .replace({
          version: { ...copy.version, hash: copy.version.hash.replace(/^./, (digit) => (digit === "0" ? "1" : "0")) },
          operations: [other, ...kept],
        });
    },
    alerts: () => alerts,
    async loseJournal(store) {
      await running.get(store)!.close();
      const journal = new Valkey(journals[store]!.url);
      await journal.flushdb();
      journal.disconnect();
      await startOn(store);
    },
    async journalSlots(store) {
      const journal = new Valkey(journals[store]!.url);
      const lists = await journal.keys("j:*");
      journal.disconnect();
      return lists.map((list) => Number(list.slice(2))).sort((a, b) => a - b);
    },

    async publish() {
      harness.clock.advanceMinutes(harness.context.settings().slotMinutes);
      const refusal = await orRefusal(backend.publish(harness.context));
      return typeof refusal === "string" ? refusal : "published";
    },
    async breakMain() {
      await main.unsafe(`create function refuse_publication() returns trigger language plpgsql as $$
        begin raise exception '${MAIN_BROKEN}'; end $$;
        create trigger refuse_publication before update on publication_state
          for each row execute function refuse_publication()`);
      return async () => {
        await main.unsafe(`drop trigger refuse_publication on publication_state; drop function refuse_publication()`);
      };
    },
    loseNextCleanUp() {
      const cleanUp = backend.intake.removeImported;
      backend.intake.removeImported = async () => {
        backend.intake.removeImported = cleanUp;
        throw new Error(CLEAN_UP_LOST);
      };
    },
    whilePublicationPrepares(work) {
      // The publisher seals twice, the second time under main's lock: `work` runs after the first only.
      const seal = backend.intake.seal;
      let prepared = false;
      return new Promise((resolve, reject) => {
        backend.intake.seal = async (cutoff, storage) => {
          const sealed = await seal(cutoff, storage);
          if (!prepared) {
            prepared = true;
            await work().then(resolve, reject);
          }
          return sealed;
        };
      });
    },

    async published() {
      const { target, baseline } = await signing();
      return (await harness.database.countSubmissions(target.petitionId)) - baseline;
    },
    async withdrawals() {
      const { target } = await signing();
      return harness.context.storage.countWithdrawalNotices(target.petitionId, new Date("2100-01-01"));
    },
    async inNewGeneration() {
      const { signer } = await signing();
      return harness.context.storage.hasCommitment(NEW_GENERATION, signer.commitment);
    },
    async logOrder() {
      const { target, baseline } = await signing();
      const entries = await harness.context.storage.listSubmissionsLog(target.petitionId, 0, 10_000);
      return entries.slice(baseline).map((entry) => toHex(entry.ciphertextHash));
    },
    async clock() {
      return (await main<{ cutoff: Date }[]>`select cutoff from publication_state where singleton`)[0]!.cutoff;
    },
    async holds(store) {
      const shards = last.get(store)!.shards;
      return activeShards
        .flatMap((shard) =>
          shards
            .shard(shard)
            .copy()
            .operations.map(({ id }) => id),
        )
        .sort();
    },
    async backUpRegistry() {
      const [saved] = await main<{ rows: string }[]>`
        select coalesce(json_agg(registry), '[]')::text as rows from ${main(REGISTRY_TABLE)} registry`;
      return { [REGISTRY_TABLE]: saved!.rows };
    },
    async restoreRegistry(backup) {
      await main.begin(async (tx) => {
        await tx`delete from ${tx(REGISTRY_TABLE)}`;
        await tx.unsafe(
          `insert into ${REGISTRY_TABLE}
            select * from json_populate_recordset(null::${REGISTRY_TABLE}, $1::text::json)`,
          [backup[REGISTRY_TABLE]!],
        );
      });
    },
    async repair() {
      const repairs = await repairScratchRegistry(main, link.transport);
      return repairs.filter(({ outcome }) => outcome === "repaired").map(({ shard }) => shard);
    },
    async discard() {
      const lost = await discardScratchNodes(main, link.transport);
      return lost.reduce((sum, { operations }) => sum + operations, 0);
    },
    async mainIsBehind(observed) {
      try {
        await assertScratchRegistryCurrent(
          main,
          observed.map((store) => running.get(store)!.shards.headers()),
        );
        return false;
      } catch (error) {
        if (error instanceof ScratchRegistryBehind) return true;
        throw error;
      }
    },
  };
}
