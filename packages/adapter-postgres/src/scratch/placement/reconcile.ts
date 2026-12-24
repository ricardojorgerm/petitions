// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A node: one process, its shards in memory and its journal. Its reconcile step compares main's registry with where the
 * shards should be and does what concerns this node; the same step runs on every node, at start, every few seconds
 * and while the node leaves; it reaches the other nodes only over the link.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { floorToSlot, type CoreContext } from "@petitions/core";
import type { Sql } from "../../connection.ts";
import { ScratchBusy, ScratchFenced } from "../layout.ts";
import { answerCall, type LinkTransport, type NodeCalls, remoteNode } from "../link.ts";
import { NodeShards } from "../node-shards.ts";
import { cleanupDelayed, standingAlerts, stepStates } from "./alerts.ts";
import { desiredPlacement, type PlacementRule } from "./desired-placement.ts";
import { type Reach, serveOwnShards } from "./own-shards.ts";
import { watchPeers } from "./peers.ts";
import {
  changeOwners,
  claimScratchNode,
  readReplayFloor,
  readScratchNodes,
  readScratchShards,
  registerFirstNode,
  releaseScratchNode,
  removeDrainedNode,
  renewScratchNode,
  setNodeDraining,
} from "./registry.ts";
import { playPart, shardsKeeping, type Step } from "./shard-step.ts";
import { type StepCallback, whenNoCommandRuns } from "./store-transition.ts";

/** How long a leaving node, or one whose node another process still runs, waits between two looks. */
const POLL_MS = 1_000;

export interface ScratchNodeOptions {
  main: Sql;
  /** This node's own Valkey, which holds its journal. */
  journal: string;
  /** The public clock: its slots name the journal's lists. */
  context: Pick<CoreContext, "clock" | "settings">;
  /** Where the other nodes reach this one; empty for a node no other can reach. */
  address: string;
  /** How this node's calls reach the node that answers at an address. */
  transport: LinkTransport;
  /** How many nodes should hold each shard, its owner included. */
  copies: number;
  /** Told, without content, of each change of a state the operator must know of. */
  alert: (line: string) => void;
  /** Where the shards should be. */
  place?: PlacementRule;
  onStep?: StepCallback;
  /** The pending budget its shards share; the server never sets it. */
  budgetBytes?: number;
}

/** What one reconcile step did. */
export interface ReconcileRound {
  /** The shards this node took over from an owner that is away. */
  tookOver: number[];
  /** The shards this node handed to the node that should own them. */
  handedOver: number[];
  /** Whether the step changed anything: a later step may then find more to do. */
  progressed: boolean;
  /** How many other nodes are present: listed, not leaving and not away. */
  peersPresent: number;
}

export type ScratchNode = Awaited<ReturnType<typeof createScratchNode>>;

/**
 * Starts the node on its journal: once no other process runs it, it is listed and reads its journal back. A shard it
 * holds at a later epoch than main names (main was restored) it leaves alone, and tells the operator, until
 * `scratch:reconcile` repairs main over the link.
 */
export async function createScratchNode(options: ScratchNodeOptions) {
  const { main, address, transport, copies, alert, place = desiredPlacement, onStep } = options;
  const instance = randomUUID();
  const shards = await NodeShards.open({
    url: options.journal,
    ...(options.budgetBytes ? { budgetBytes: options.budgetBytes } : {}),
    // By the minute the slot starts, not its number: that falls when the slot length is raised, and lists only go up.
    currentSlot: () =>
      floorToSlot(options.context.clock.now(), options.context.settings().slotMinutes).getTime() / 60_000,
    async claim(id) {
      while (!(await claimScratchNode(main, { id, host: address, copies }, instance))) await sleep(POLL_MS);
    },
  });
  const { id } = shards;
  let cleanup: Promise<void> | undefined;
  /** The node stops: its journal is closed, and another process may run it at once. */
  async function close(): Promise<void> {
    await shards.close();
    await cleanup;
    await releaseScratchNode(main, id, instance);
  }
  await registerFirstNode(main, id).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  /** The other nodes as reached before, each with the breaker that pauses it while it does not answer. */
  const others = new Map<string, NodeCalls>();
  const reach: Reach = (node, peerAddress) => {
    if (node === id) return own;
    const known = `${node} ${peerAddress}`;
    let other = others.get(known);
    if (!other) {
      const unlisted = () => Promise.reject(new ScratchBusy("main lists no address for the scratch node"));
      other = remoteNode(node, peerAddress ? transport(peerAddress) : unlisted);
      others.set(known, other);
    }
    return other;
  };
  const own = serveOwnShards({ main, shards, reach, alert });
  const lookAtPeers = watchPeers(id, reach);
  const report = standingAlerts(alert);

  /** Compaction can outlast the node's lease even while Valkey is healthy. */
  function cleanImported(importedThrough: Date | undefined): void {
    cleanup ??= shards
      .forget(importedThrough)
      .then(
        () => report("scratch-compaction-delayed", undefined),
        (error: unknown) => report("scratch-compaction-delayed", cleanupDelayed(error, shards.failure)),
      )
      .finally(() => {
        cleanup = undefined;
      });
  }

  async function step(now: number): Promise<ReconcileRound> {
    if (!(await renewScratchNode(main, id, instance))) {
      await shards.close();
      throw new ScratchFenced("another process runs this scratch node now");
    }
    // Read before main: an epoch main gives while this runs is then never mistaken for a restore.
    const mine = shards.headers();
    const [nodes, rows, importedThrough] = await Promise.all([
      readScratchNodes(main),
      readScratchShards(main),
      readReplayFloor(main),
    ]);
    cleanImported(importedThrough);
    const peers = await lookAtPeers(nodes, rows, now);
    const desired = place(peers.present, copies);
    const leaving = nodes.some((node) => node.id === id && node.draining);
    const peersPresent = peers.present.filter((node) => node !== id).length;
    const current: Step = { main, shards, mine, peers, desired, onStep };

    /** Whether this leaving node may go; the operator is told when nothing moves any more. */
    async function mayLeave(progressed: boolean): Promise<boolean> {
      const waiting = shardsKeeping(
        id,
        await readScratchShards(main),
        copies,
        (shard) => shards.shard(shard).bytes > 0,
      );
      const stuck = waiting.length > 0 && !progressed && peersPresent > 0;
      report(
        "scratch-drain-waiting",
        stuck ? `shards ${waiting.join(",")} are not yet on ${copies} other nodes nor imported by main` : undefined,
      );
      return waiting.length === 0;
    }

    const done = await whenNoCommandRuns(main, async () => {
      // Side by side: a copy waits for its holder's next tick, and the shards do not wait for one another.
      const results = await Promise.all(rows.map((row) => playPart(current, row)));
      const handedOver = await changeOwners(
        main,
        results.flatMap(({ handOver }) => handOver ?? []),
      );
      if (handedOver.length) await onStep?.();
      const behind = results.filter((result) => result.behind).map(({ shard }) => shard);
      const tookOver = results.filter((result) => result.tookOver).map(({ shard }) => shard);
      const progressed = handedOver.length > 0 || results.some((result) => result.progressed);

      for (const node of nodes)
        if (node.id !== id && node.draining && peers.away(node.id)) await removeDrainedNode(main, node.id);
      if (leaving && (await mayLeave(progressed))) await removeDrainedNode(main, id);

      if (tookOver.length) alert(`scratch-shards-taken-over shards ${tookOver.join(",")}`);
      const kept = results.flatMap(({ served }) => served ?? []).filter((row) => !handedOver.includes(row.shard));
      const { away } = peers;
      const found = { nodes, rows, kept, behind, away, peersPresent, leaving, copies, address };
      for (const [state, detail] of stepStates(found)) report(state, detail);
      const round: ReconcileRound = { tookOver, handedOver, progressed, peersPresent };
      return { round, failures: results.flatMap(({ failures }) => failures) };
    });
    if (!done) return { tookOver: [], handedOver: [], progressed: false, peersPresent };
    const { round, failures } = done.value;
    if (failures.length > 1) throw new AggregateError(failures, "scratch reconcile step failed");
    if (failures.length) throw failures[0];
    return round;
  }

  let last: Promise<unknown> = Promise.resolve();
  /** One reconcile step at time `now` (milliseconds). Steps of one node never overlap. */
  function reconcile(now = performance.now()): Promise<ReconcileRound> {
    const next = last.then(
      () => step(now),
      () => step(now),
    );
    last = next;
    return next;
  }

  return {
    id,
    reach,
    /** Its shards as they are now; read them, the node alone changes them. */
    shards,
    /** Answers one written call that another node sent this one over the link; none once its journal stopped. */
    answer: (call: string) => (shards.failure ? Promise.reject(shards.failure) : answerCall(id, own, call)),
    /** Whether this node serves: its journal has not stopped. */
    serves: () => !shards.failure,
    sampleShardHealth: own.sampleShardHealth,
    reconcile,
    close,
    /**
     * The node leaves: it is marked as leaving, hands its shards over and waits until everything it still holds is
     * on the wanted number of other nodes or imported by main; then it is off main's list (`left`). With no other
     * node present there is nobody to hand anything to: it stays listed with its shards (`kept`). Once `until` is
     * aborted it stops waiting and stays listed as leaving, with what it holds (`waiting`); starting again rejoins it.
     * A node that another process runs now is that process's: it is left as it is (`left`).
     */
    async leave(until?: AbortSignal): Promise<"left" | "kept" | "waiting"> {
      if (!(await setNodeDraining(main, id, true, instance))) return "left";
      for (;;) {
        const round = await reconcile();
        if (!(await readScratchNodes(main)).some((node) => node.id === id)) return "left";
        if (!round.peersPresent) {
          await setNodeDraining(main, id, false, instance);
          return "kept";
        }
        if (until?.aborted) return "waiting";
        if (!round.progressed) await sleep(POLL_MS);
      }
    },
  };
}
