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
import { desiredPlacement, type PlacementRule } from "./desired-placement.ts";
import { type Reach, serveOwnShards } from "./own-shards.ts";
import {
  changeOwner,
  changeOwners,
  type ChangeOfOwner,
  claimScratchNode,
  dropHolder,
  readReplayFloor,
  readScratchNodes,
  readScratchShards,
  registerFirstNode,
  releaseScratchNode,
  removeDrainedNode,
  renewScratchNode,
  type ScratchShard,
  setNodeDraining,
} from "./registry.ts";
import { holdShard, type StepCallback, whenNoCommandRuns } from "./store-transition.ts";

/** How long a node must have been unreachable before it counts as away: its shards are taken over and placed elsewhere. */
const AWAY_AFTER_MS = 30_000;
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
 * The alert line for the shards that have fewer copies than `copies`, or nothing when every shard has them. It names
 * shard numbers and counts only.
 */
export function missingCopiesAlert(shards: readonly { shard: number; holders: readonly string[] }[], copies: number) {
  const short = shards.filter((row) => 1 + row.holders.length < copies);
  if (!short.length) return undefined;
  const present = (count: number) => short.filter((row) => 1 + row.holders.length === count).map((row) => row.shard);
  const groups = [...new Set(short.map((row) => 1 + row.holders.length))].sort();
  return groups.map((count) => `shards ${present(count).join(",")} have ${count} of ${copies} copies`).join("; ");
}

/** A stopped journal wraps the first failure. Never print the command, its arguments or URL credentials. */
function cleanupError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const message = error.message
    .replace(/\/\/[^/\s@]*@/g, "//***@")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300);
  return `${error.constructor.name}: ${message}`;
}

/** Tells the operator of a named state once for each change of it: when it begins, when it differs, when it is over. */
function standingAlerts(alert: (line: string) => void) {
  const told = new Map<string, string>();
  return (state: string, detail: string | undefined) => {
    if (told.get(state) === detail) return;
    if (detail === undefined) told.delete(state);
    else told.set(state, detail);
    alert(detail === undefined ? `${state}-cleared` : `${state} ${detail}`);
  };
}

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
  /** When each node that does not answer was first seen not to. */
  const silentSince = new Map<string, number>();
  const report = standingAlerts(alert);

  /** Compaction can outlast the node's lease even while Valkey is healthy. */
  function cleanImported(importedThrough: Date | undefined): void {
    cleanup ??= shards
      .forget(importedThrough)
      .then(
        () => report("scratch-compaction-delayed", undefined),
        (error: unknown) => {
          const stopped = shards.failure;
          const detail = stopped
            ? `${stopped.message}, restart required (${cleanupError(stopped.cause)})`
            : `journal cleanup will be retried (${cleanupError(error)})`;
          report("scratch-compaction-delayed", detail);
        },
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
    const known = new Set([...nodes.map((node) => node.id), ...rows.map((row) => row.owner)]);
    const reachPeer = (node: string) => reach(node, nodes.find((listed) => listed.id === node)?.host);
    /** What each other node holds, for those that answer now. */
    const copiesOfPeers = new Map<string, Awaited<ReturnType<NodeCalls["headers"]>>>();
    await Promise.allSettled(
      [...known]
        .filter((node) => node !== id)
        .map(async (node) => copiesOfPeers.set(node, await reachPeer(node).headers())),
    );

    for (const node of silentSince.keys()) if (!known.has(node)) silentSince.delete(node);
    for (const node of known) {
      if (node === id || copiesOfPeers.has(node)) silentSince.delete(node);
      else if (!silentSince.has(node)) silentSince.set(node, now);
    }
    const away = (node: string) => now - (silentSince.get(node) ?? now) >= AWAY_AFTER_MS;
    const present = nodes.filter((node) => !node.draining && !away(node.id)).map((node) => node.id);
    const desired = place(present, copies);
    const leaving = nodes.some((node) => node.id === id && node.draining);
    const round: ReconcileRound = {
      tookOver: [],
      handedOver: [],
      progressed: false,
      peersPresent: present.filter((node) => node !== id).length,
    };
    const failures: unknown[] = [];

    const hasMyRow = (node: string, shard: number) => {
      const copy = copiesOfPeers.get(node)?.get(shard);
      const held = mine.get(shard);
      return copy?.epoch === held?.epoch && copy?.count === held?.count && copy?.hash === held?.hash;
    };

    /**
     * For a shard this node owns: it follows main's epoch, the nodes that should hold the shard are listed and
     * given its whole set, and the holders no longer wanted leave once the wanted ones are listed. Answers the change
     * of owner to make when another node should own the shard and is ready to.
     */
    async function serve(row: ScratchShard): Promise<{ row: ScratchShard; handOver?: ChangeOfOwner }> {
      shards.stamp(row.shard, BigInt(row.epoch));
      const wanted = desired.get(row.shard) ?? [];
      let listed = row;
      let complete = true;
      for (const node of wanted) {
        if (node === id || (listed.holders.includes(node) && hasMyRow(node, row.shard))) continue;
        // A node that is silent and not yet away is waited for: nothing is given to it, and nobody leaves for it.
        if (!copiesOfPeers.has(node)) {
          complete = false;
          continue;
        }
        try {
          listed = await holdShard(main, shards, reachPeer(node), listed, node, onStep);
          round.progressed = true;
        } catch (error) {
          failures.push(error);
          complete = false;
        }
      }
      if (!complete) return { row: listed };
      for (const holder of listed.holders) {
        if (wanted.includes(holder) || !(await dropHolder(main, listed, holder))) continue;
        listed = { ...listed, holders: listed.holders.filter((kept) => kept !== holder) };
        round.progressed = true;
      }
      const owner = wanted[0];
      return owner && owner !== id ? { row: listed, handOver: { at: listed, holder: owner } } : { row: listed };
    }

    /** For a shard this node holds a copy of: it takes the shard over once its owner is away. */
    async function takeOverIfLost(row: ScratchShard): Promise<void> {
      const current = mine.get(row.shard)?.epoch === BigInt(row.epoch);
      if (!away(row.owner) || !current || !(await changeOwner(main, row, id))) return;
      shards.stamp(row.shard, BigInt(row.epoch) + 1n);
      round.tookOver.push(row.shard);
      round.progressed = true;
      await onStep?.();
    }

    /**
     * Whether this leaving node may go: main lists it for nothing, and every shard it still holds something of is on
     * the wanted number of other nodes. What main has imported is forgotten.
     */
    async function mayLeave(): Promise<boolean> {
      const waiting: number[] = [];
      for (const row of await readScratchShards(main)) {
        const listedHere = row.owner === id || row.holders.includes(id);
        const shortElsewhere = 1 + row.holders.length < copies;
        if (listedHere || (shortElsewhere && shards.shard(row.shard).bytes > 0)) waiting.push(row.shard);
      }
      const stuck = waiting.length > 0 && !round.progressed && round.peersPresent > 0;
      report(
        "scratch-drain-waiting",
        stuck ? `shards ${waiting.join(",")} are not yet on ${copies} other nodes nor imported by main` : undefined,
      );
      return waiting.length === 0;
    }

    /** Tells the operator of what this step found, each state once for each change of it. */
    function tellOperator(behind: readonly number[], owned: readonly ScratchShard[]): void {
      if (round.tookOver.length) alert(`scratch-shards-taken-over shards ${round.tookOver.join(",")}`);
      report(
        "scratch-registry-behind",
        behind.length ? `shards ${behind.join(",")}; see scratch:reconcile` : undefined,
      );
      const kept = owned.filter((row) => !round.handedOver.includes(row.shard));
      const short = leaving ? undefined : missingCopiesAlert(kept, copies);
      report("scratch-copies-missing", short && `${short}; ${round.peersPresent + 1} nodes are present`);
      const lost = rows.filter((row) => away(row.owner) && !row.holders.length).map((row) => row.shard);
      report(
        "scratch-owner-away",
        lost.length ? `shards ${lost.join(",")} have no reachable copy; publication is held` : undefined,
      );
      report(
        "scratch-copies-setting-differs",
        nodes.some((node) => node.copies !== copies) ? "nodes were started with different SCRATCH_COPIES" : undefined,
      );
      const unreachable = !address && round.peersPresent > 0;
      report("scratch-node-unreachable", unreachable ? "set SCRATCH_NODE_ADDRESS: other nodes are present" : undefined);
    }

    /** This node's part in one shard: serve it, take it over, or (main behind, or not listed) nothing. */
    async function play(row: ScratchShard): Promise<{ behind?: number; served?: Awaited<ReturnType<typeof serve>> }> {
      if ((mine.get(row.shard)?.epoch ?? 0n) > BigInt(row.epoch)) return { behind: row.shard };
      try {
        if (row.owner === id) return { served: await serve(row) };
        if (row.holders.includes(id)) await takeOverIfLost(row);
      } catch (error) {
        failures.push(error);
      }
      return {};
    }

    const changed = await whenNoCommandRuns(main, async () => {
      // Side by side: a copy waits for its holder's next tick, and the shards do not wait for one another.
      const played = await Promise.all(rows.map(play));
      const behind = played.flatMap(({ behind }) => (behind === undefined ? [] : [behind]));
      const owned = played.flatMap(({ served }) => (served ? [served.row] : []));
      const handOvers = played.flatMap(({ served }) => (served?.handOver ? [served.handOver] : []));
      round.handedOver = await changeOwners(main, handOvers);
      if (round.handedOver.length) {
        round.progressed = true;
        await onStep?.();
      }
      for (const node of nodes)
        if (node.id !== id && node.draining && away(node.id)) await removeDrainedNode(main, node.id);
      if (leaving && (await mayLeave())) await removeDrainedNode(main, id);

      tellOperator(behind, owned);
    });
    if (failures.length) throw failures[0];
    return changed ? round : { ...round, progressed: false };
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
     */
    async leave(until?: AbortSignal): Promise<"left" | "kept" | "waiting"> {
      if (!(await setNodeDraining(main, id, true))) return "left";
      for (;;) {
        const round = await reconcile();
        if (!(await readScratchNodes(main)).some((node) => node.id === id)) return "left";
        if (!round.peersPresent) {
          await setNodeDraining(main, id, false);
          return "kept";
        }
        if (until?.aborted) return "waiting";
        if (!round.progressed) await sleep(POLL_MS);
      }
    },
  };
}
