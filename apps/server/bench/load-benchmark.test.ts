// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What one server process takes and what holds its thread: signatures through the real route with real tickets
 * and proofs (one node, then three nodes keeping two copies, with and without the response floor), how late the
 * thread's timers run meanwhile, the statements a signature costs, what the thread spends its time on, what
 * happens above the saturating load, and the group answer, a cold tree rebuild and a start (the tree made from
 * every leaf or from its saved edge, on the worker thread or on the server's) at three group sizes. Skipped
 * in the ordinary suite; run it with `pnpm bench:load` against disposable databases only. The nodes of a
 * three-node run share this one process and its thread. Publication is measured by `pnpm bench:scratch`.
 *
 * Settings: BENCH_LOAD_SCALE (1; scales the signatures of each step), BENCH_LOAD_FLOOR_MS (1500),
 * BENCH_LOAD_OVERLOAD_SECONDS (3), BENCH_LOAD_OVERLOAD_TIMES (1,2,5; multiples of the saturating load),
 * BENCH_LOAD_ONLY=overload (the one-node steps and the overload alone), BENCH_LOAD_MEMBERS (10000,100000,500000),
 * BENCH_LOAD_OUTPUT (file for the JSON).
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import net from "node:net";
import os from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { buildTreesWith, today } from "@petitions/core";
import { dayStart } from "@petitions/core/dates";
import { randomBytes, signingMessage, signingScope } from "@petitions/crypto";
import { createMembershipProof, verifyMembershipProof } from "@petitions/crypto/semaphore";
import { buildGroup, DEFAULT_TREE_DEPTH, identityCommitment, treeRoot } from "@petitions/crypto/semaphore-identity";
import { mainLeaves, nextGroupRoot } from "../../../packages/core/src/services/membership/group-tree.ts";
import { rightEdge } from "../../../packages/core/src/services/membership/tree-edge.ts";
import { TEST_DATABASE_URL } from "../../../packages/adapter-postgres/src/testing.ts";
import {
  artifacts,
  groupCommitments,
  prepareSignature,
  publish,
  registerMember,
  type PreparedSignature,
} from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { summary } from "@petitions/test-helpers/measure";
import { buildTreeOffThread, heavyWork, readTree } from "../src/heavy-work.ts";
import { hasScratchJournals } from "@petitions/test-helpers/integration/scratch";
import { startLinkedServers } from "../test/linked-servers.ts";
import type { LoadPace, LoadRequest, LoadResult } from "./load-client.ts";

const setting = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const enabled = process.env["BENCH_LOAD"] === "1";
const overloadOnly = process.env["BENCH_LOAD_ONLY"] === "overload";

const LOOP_RESOLUTION_MS = 1;

/**
 * Runs `work` and says how this thread, the server's, fared meanwhile: the share of the time it was busy, and
 * how late a timer due every millisecond ran (a late timer is a request waiting for the thread).
 */
async function watched<Result>(work: () => Promise<Result>) {
  const delay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  const before = performance.eventLoopUtilization();
  delay.enable();
  const result = await work();
  // A turn of the timers, so the wait that `work` ended with is counted.
  await sleep(5 * LOOP_RESOLUTION_MS);
  delay.disable();
  // The monitor reports the time between two timers: the resolution is what an idle thread shows.
  const late = (nanoseconds: number) => round(Math.max(0, nanoseconds / 1e6 - LOOP_RESOLUTION_MS));
  return {
    result,
    thread: {
      busyShare: round(performance.eventLoopUtilization(before).utilization, 2),
      lateMs: { p50: late(delay.percentile(50)), p99: late(delay.percentile(99)), max: late(delay.max) },
    },
  };
}

/** Whose code a profiled function is: the package it was installed as, the workspace directory, or the runtime. */
function ownerOf({ url, functionName }: { url: string; functionName: string }): string {
  if (url === "") return functionName;
  if (url.startsWith("wasm:")) return "wasm";
  if (url.startsWith("node:")) return "node";
  const installed = url.split("node_modules/");
  if (installed.length > 1) return /^(?:@[^/]+\/)?[^/]+/.exec(installed.at(-1)!)![0];
  return /(?:apps|packages|regions|tests)\/[^/]+/.exec(url)?.[0] ?? url;
}

/**
 * Runs `work` under the sampling profiler and returns the shares of the time this thread was not idle: by whose
 * code was running, and the functions that took most.
 */
async function profiled(work: () => Promise<unknown>) {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.start");
  await work();
  const { profile } = await session.post("Profiler.stop");
  session.disconnect();
  const frames = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
  const byOwner = new Map<string, number>();
  const byFunction = new Map<string, number>();
  const add = (to: Map<string, number>, name: string, microseconds: number) =>
    to.set(name, (to.get(name) ?? 0) + microseconds);
  (profile.samples ?? []).forEach((id, index) => {
    const frame = frames.get(id)!;
    const owner = ownerOf(frame);
    if (owner === "(idle)") return;
    const microseconds = profile.timeDeltas?.[index] ?? 0;
    add(byOwner, owner, microseconds);
    add(byFunction, `${owner}: ${frame.functionName || "(anonymous)"}`, microseconds);
  });
  const busy = [...byOwner.values()].reduce((total, each) => total + each, 0);
  const largest = (shares: Map<string, number>) =>
    Object.fromEntries(
      [...shares]
        .sort(([, left], [, right]) => right - left)
        .slice(0, 15)
        .map(([name, each]) => [name, round(each / busy, 3)]),
    );
  return { byOwner: largest(byOwner), byFunction: largest(byFunction) };
}

const SYNC = "S".charCodeAt(0);
const QUERY = "Q".charCodeAt(0);

/** The statements in what a PostgreSQL client sends: each ends in a Sync, or is one simple Query. */
function statementsIn(sent: Uint8Array): number {
  const view = new DataView(sent.buffer, sent.byteOffset, sent.byteLength);
  let statements = 0;
  for (let at = 0; at + 5 <= sent.length;) {
    const length = view.getInt32(at + 1);
    // Not a message with a type: the start of a connection.
    if (length < 4) break;
    if (sent[at] === SYNC || sent[at] === QUERY) statements++;
    at += 1 + length;
  }
  return statements;
}

/**
 * Runs `work` and returns, for each port in `ports`, what this process sent it meanwhile: the writes, and the
 * PostgreSQL statements in them (begin and commit count; meaningless for a port that is not a database's).
 */
async function sentTo(ports: ReadonlyMap<number, string>, work: () => Promise<unknown>) {
  const sent = new Map([...ports.values()].map((name) => [name, { writes: 0, statements: 0 }]));
  const write = net.Socket.prototype.write;
  net.Socket.prototype.write = function (this: net.Socket, ...parameters: Parameters<typeof write>) {
    const to = sent.get(ports.get(this.remotePort ?? 0) ?? "");
    const [chunk] = parameters;
    if (to) {
      to.writes++;
      if (chunk instanceof Uint8Array) to.statements += statementsIn(chunk);
    }
    return write.apply(this, parameters);
  } as typeof write;
  try {
    await work();
  } finally {
    net.Socket.prototype.write = write;
  }
  return sent;
}

const portOf = (address: string) => Number(new URL(address.includes("://") ? address : `http://${address}`).port);

function load(request: LoadRequest): Promise<LoadResult> {
  const worker = new Worker(new URL("./load-client.ts", import.meta.url), { workerData: request });
  return new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
}

/**
 * Runs `work` on `nodes` servers (each with its own journal, keeping two copies when there are several), with a
 * published petition a member can sign any number of times, a ticket and a proof each time.
 */
async function withSite<Result>(
  nodes: number,
  floorMs: number,
  work: (site: {
    prepare(count: number): Promise<PreparedSignature[]>;
    /** Sends `count` new signatures at `pace`, spread over the servers. */
    run(pace: LoadPace, count: number): Promise<ReturnType<typeof report>>;
    send(pace: LoadPace, prepared: readonly PreparedSignature[]): Promise<LoadResult>;
    /** What a proof check is given for `prepared`. */
    expectations(prepared: PreparedSignature): Promise<Parameters<typeof verifyMembershipProof>[1]>;
    ports: Map<number, string>;
    /** Closes the slot and publishes it, which empties the nodes. */
    publish(): Promise<void>;
  }) => Promise<Result>,
): Promise<Result> {
  const h = await createHarness({
    submission: { responseFloorMilliseconds: floorMs },
    rateLimits: { requestsPerIpPerMinute: 1_000_000_000 },
  });
  const linked = await startLinkedServers(h, nodes, { copies: Math.min(nodes, 2) });
  try {
    const author = await registerMember(h);
    const signer = await registerMember(h);
    // A third member: the anonymity floor counts logged members.
    await registerMember(h);
    await h.closeSlot();
    const petition = await publish(h, author, { slug: "load-" + randomUUID().slice(0, 8) });
    await h.closeSlot();
    await linked.servers[0]!.split.publish(linked.servers[0]!.context);
    await linked.settle();
    const commitments = await groupCommitments(h);
    const scale = setting("BENCH_LOAD_SCALE", 1);

    async function prepare(count: number) {
      const prepared: PreparedSignature[] = [];
      while (prepared.length < count)
        prepared.push(await prepareSignature(h, signer, petition, { fullName: "Synthetic signer" }, commitments));
      return prepared;
    }
    const send = (pace: LoadPace, prepared: readonly PreparedSignature[]) =>
      load({
        targets: linked.servers.map(({ origin }) => `${origin}/api/submissions`),
        origin: h.context.config.site.origin,
        bodies: prepared.map(({ body }) => JSON.stringify(body)),
        pace,
      });
    return await work({
      prepare,
      send,
      async run(pace, count) {
        const prepared = await prepare(Math.max("clients" in pace ? pace.clients : 1, Math.round(count * scale)));
        const { result, thread } = await watched(() => send(pace, prepared));
        return report(result, thread);
      },
      async expectations({ ticket, sealed }) {
        return {
          scope: await signingScope(petition.petitionId),
          message: await signingMessage(petition.versionHash, sealed.ciphertextHash, ticket.token),
          treeDepth: h.context.config.treeDepth,
        };
      },
      async publish() {
        await h.closeSlot();
        await linked.servers[0]!.split.publish(linked.servers[0]!.context);
      },
      ports: new Map([
        [portOf(TEST_DATABASE_URL), "main"],
        [portOf(process.env["SCRATCH_VALKEY_TEST_URL"]!), "journals"],
        ...linked.servers.map(({ linkAddress }, index) => [portOf(linkAddress), `link to node ${index + 1}`] as const),
      ]),
    });
  } finally {
    await linked.close();
    await h.close();
  }
}

/** One run in numbers. `perBusySecond` is the rate one fully used thread would reach: the figure per core. */
function report(result: LoadResult, thread: Awaited<ReturnType<typeof watched>>["thread"]) {
  const outcomes: Record<string, number> = {};
  for (const { outcome } of result.answers) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  const accepted = outcomes["accepted"] ?? 0;
  const msOf = (outcome: string) => result.answers.filter((answer) => answer.outcome === outcome).map(({ ms }) => ms);
  return {
    sent: result.answers.length,
    seconds: round(result.seconds, 2),
    acceptedPerSecond: round(accepted / result.seconds),
    perBusySecond: round(accepted / result.seconds / Math.max(thread.busyShare, 0.01)),
    outcomes,
    answerMs: summary(result.answers.map(({ ms }) => ms)),
    answerMsByOutcome: Object.fromEntries(Object.keys(outcomes).map((outcome) => [outcome, summary(msOf(outcome))])),
    thread,
  };
}

/** The closed-loop steps of a site: `[clients, signatures]`. */
type Steps = readonly (readonly [clients: number, signatures: number])[];

async function steps(site: Parameters<Parameters<typeof withSite>[2]>[0], plan: Steps) {
  const runs = [];
  for (const [clients, signatures] of plan) runs.push({ clients, ...(await site.run({ clients }, signatures)) });
  return runs;
}

/** What each signature of `count`, sent one at a time, makes this process send to each database and node. */
async function sentPerSignature(site: Parameters<Parameters<typeof withSite>[2]>[0], count: number) {
  // The first signatures open the connections and prepare the statements.
  await site.send({ clients: 1 }, await site.prepare(6));
  const prepared = await site.prepare(count);
  const sent = await sentTo(site.ports, () => site.send({ clients: 1 }, prepared));
  return Object.fromEntries(
    [...sent].map(([name, { writes, statements }]) => [
      name,
      { writes: round(writes / count), statements: round(statements / count) },
    ]),
  );
}

it.skipIf(!enabled)(
  "measures signing through the route, the thread meanwhile, and the load above saturation",
  async () => {
    if (!hasScratchJournals) throw new Error("The load benchmark requires a disposable test Valkey");
    const floorMs = setting("BENCH_LOAD_FLOOR_MS", 1500);

    const oneNode = await withSite(1, 0, async (site) => {
      const idle = (await watched(() => sleep(1000))).thread;

      const [checked] = await site.prepare(1);
      const expected = await site.expectations(checked!);
      const checks: number[] = [];
      const checking = await watched(async () => {
        for (let index = 0; index < 40; index++) {
          const started = performance.now();
          expect(await verifyMembershipProof(checked!.body.proof, expected)).toBeDefined();
          checks.push(performance.now() - started);
        }
      });

      const closedLoop = await steps(site, [
        [1, 30],
        [8, 160],
        [32, 256],
        [128, 256],
      ]);
      const saturating = Math.max(...closedLoop.map(({ acceptedPerSecond }) => acceptedPerSecond));
      const perSignature = overloadOnly ? undefined : await sentPerSignature(site, 20);
      const profiledSignatures = await site.prepare(
        overloadOnly ? 0 : Math.round(200 * setting("BENCH_LOAD_SCALE", 1)),
      );
      const threadTimeShares = await profiled(() => site.send({ clients: 32 }, profiledSignatures));

      const overloadSeconds = setting("BENCH_LOAD_OVERLOAD_SECONDS", 3);
      const overload = [];
      for (const times of (process.env["BENCH_LOAD_OVERLOAD_TIMES"] ?? "1,2,5").split(",").map(Number)) {
        const perSecond = Math.round(times * saturating);
        const run = await site.run({ perSecond }, perSecond * overloadSeconds);
        // Whether the server still answers a lone signature once the backlog has gone.
        overload.push({ times, perSecond, ...run, afterwards: await site.run({ clients: 1 }, 5) });
      }
      if (overloadOnly) return { closedLoop, saturatingPerSecond: saturating, overload };
      // The nodes now hold every signature of this run: the first steps again, before and after they are emptied.
      const withStoresFull = await steps(site, [[8, 160]]);
      await site.publish();
      const withStoresEmptied = await steps(site, [[8, 160]]);
      return {
        idleThread: idle,
        proofCheck: { ms: summary(checks), thread: checking.thread },
        closedLoop,
        saturatingPerSecond: saturating,
        sentPerSignature: perSignature,
        threadTimeShares,
        overload,
        withStoresFull,
        withStoresEmptied,
      };
    });
    console.log("LOAD_BENCH oneNode " + JSON.stringify(oneNode));
    const output = process.env["BENCH_LOAD_OUTPUT"];
    if (overloadOnly) {
      if (output) await writeFile(output, JSON.stringify({ oneNode }, null, 2) + "\n");
      return;
    }

    const oneNodeWithFloor = await withSite(1, floorMs, (site) =>
      steps(site, [
        [16, 32],
        [192, 384],
      ]),
    );
    console.log("LOAD_BENCH oneNodeWithFloor " + JSON.stringify(oneNodeWithFloor));

    const threeNodes = await withSite(3, 0, async (site) => ({
      closedLoop: await steps(site, [
        [1, 30],
        [32, 256],
        [128, 256],
      ]),
      sentPerSignature: await sentPerSignature(site, 20),
    }));
    console.log("LOAD_BENCH threeNodes " + JSON.stringify(threeNodes));

    const threeNodesWithFloor = await withSite(3, floorMs, (site) => steps(site, [[192, 384]]));
    console.log("LOAD_BENCH threeNodesWithFloor " + JSON.stringify(threeNodesWithFloor));

    const results = {
      machine: {
        cpu: os.cpus()[0]?.model,
        cores: os.cpus().length,
        memoryGb: Math.round(os.totalmem() / 2 ** 30),
        node: process.version,
      },
      floorMs,
      oneNode,
      oneNodeWithFloor,
      threeNodes,
      threeNodesWithFloor,
    };
    if (output) await writeFile(output, JSON.stringify(results, null, 2) + "\n");
  },
  90 * 60_000,
);

/** A commitment like a member's: a number below the proof system's field order (253 bits here), in decimal. */
function syntheticCommitment(): string {
  const bytes = randomBytes(32);
  bytes[0]! &= 0x1f;
  return BigInt("0x" + Buffer.from(bytes).toString("hex")).toString();
}

/**
 * Asks `ask` every 20 ms, one at a time, until `done` and once more: how long the first answer took, and the longest
 * wait for one, counted from when it was due (a thread that is held delays the asking too).
 */
async function askedUntil(done: () => boolean, ask: () => Promise<unknown>) {
  const waitedMs: number[] = [];
  let due = performance.now();
  for (let finished = false; ; finished = done()) {
    await ask();
    waitedMs.push(performance.now() - due);
    if (finished) break;
    due = performance.now() + 20;
    await sleep(20);
  }
  return { asked: waitedMs.length, firstMs: round(waitedMs[0]!), longestWaitMs: round(Math.max(...waitedMs)) };
}

/** Makes this process keep no group's tree, as one that has just started: the trees kept are few, and these take their places. */
async function forgetTrees(storage: Parameters<typeof nextGroupRoot>[0]) {
  for (const unused of ["none-1", "none-2", "none-3", "none-4"]) await nextGroupRoot(storage, unused, undefined, []);
}

it.skipIf(!enabled)(
  "measures the group answer, a cold tree rebuild and a start by the number of members",
  async () => {
    if (!hasScratchJournals) throw new Error("The load benchmark requires a disposable test Valkey");
    const sizes = (process.env["BENCH_LOAD_MEMBERS"] ?? "10000,100000,500000").split(",").map(Number);
    const h = await createHarness();
    const linked = await startLinkedServers(h, 1);
    // As a started server builds a tree (start.ts).
    buildTreesWith(buildTreeOffThread, readTree);
    // A proof to check while a tree is made: checking one costs the same whatever the group's size.
    const secret = randomBytes(32);
    const expected = { message: randomBytes(32), scope: randomBytes(32), treeDepth: DEFAULT_TREE_DEPTH };
    const proof = await createMembershipProof({
      ...expected,
      identitySecret: secret,
      commitments: [identityCommitment(secret), syntheticCommitment()],
      artifacts,
    });
    expect(await verifyMembershipProof(proof, expected)).toBeDefined();
    try {
      const { storage } = h.context;
      const [server] = linked.servers;
      const slotMinutes = h.context.settings().slotMinutes;
      const results = [];
      for (const members of sizes) {
        const groupId = `bench-${members}`;
        await storage.openGroupGeneration(
          {
            groupId,
            family: groupId,
            generation: 1,
            openedAt: dayStart(today(h.context)),
            overlapUntil: null,
            closeAtSize: null,
            closedAt: null,
          },
          "benchmark",
          "",
        );
        for (let added = 0; added < members; added += 10_000)
          await storage.insertCommitments(
            groupId,
            Array.from({ length: Math.min(10_000, members - added) }, syntheticCommitment),
          );
        await storage.assignPendingToBatch(groupId, 1);

        const readStarted = performance.now();
        const leaves = await mainLeaves(storage, groupId, 0, 1);
        const readMs = performance.now() - readStarted;
        const hashStarted = performance.now();
        const tree = buildGroup(leaves);
        const root = treeRoot(tree);
        const hashMs = performance.now() - hashStarted;
        const slotNo = Math.floor(h.clock.now().getTime() / (slotMinutes * 60_000));
        await storage.insertGroupRoot({ groupId, batchNo: 1, root, size: members, slotNo, slotMinutes, logged: false });
        const latest = await storage.latestGroupRoot(groupId);
        // The root's slot closes and is published, so the public answer serves it.
        await h.closeSlot();
        await server!.split.publish(server!.context);

        // As a server that has just started changes the group: every leaf read and hashed, the root checked.
        const coldStarted = performance.now();
        // Whether the server answers meanwhile: a small request every 20 ms until the tree is built.
        const answeredMs: number[] = [];
        let rebuilding = true;
        const asking = (async () => {
          while (rebuilding) {
            const asked = performance.now();
            await (await fetch(`${server!.origin}/healthz`)).arrayBuffer();
            answeredMs.push(performance.now() - asked);
            await sleep(20);
          }
        })();
        const cold = await watched(() => nextGroupRoot(storage, groupId, latest, []));
        const coldMs = performance.now() - coldStarted;
        rebuilding = false;
        await asking;
        expect(cold.result).toEqual({ root, size: members });
        const keptStarted = performance.now();
        await nextGroupRoot(storage, groupId, latest, []);
        const keptMs = performance.now() - keptStarted;

        const answers = [];
        let body = new Uint8Array();
        for (const _ of ["first", "second"]) {
          const started = performance.now();
          const answer = await watched(async () => {
            const response = await fetch(`${server!.origin}/api/groups/${groupId}`);
            expect(response.status).toBe(200);
            body = new Uint8Array(await response.arrayBuffer());
          });
          answers.push({ ms: Math.round(performance.now() - started), threadLateMaxMs: answer.thread.lateMs.max });
        }
        // A start: no tree kept, then the first change to the group, which needs its tree. Meanwhile the group
        // list and a proof check are asked for, again and again, until the tree is there.
        const starts = [];
        for (const from of ["every leaf", "the saved edge"] as const) {
          const edge = from === "the saved edge" ? rightEdge(tree, members) : null;
          await h.database.sql`update group_roots set edge = ${edge}::text[] where group_id = ${groupId}`;
          for (const thread of ["the worker's", "the server's"] as const) {
            buildTreesWith(thread === "the worker's" ? buildTreeOffThread : async (all) => buildGroup(all), readTree);
            await forgetTrees(storage);
            let madeMs: number | undefined;
            const startedAt = performance.now();
            const start = await watched(async () => {
              const making = nextGroupRoot(storage, groupId, latest, []).finally(
                () => (madeMs = performance.now() - startedAt),
              );
              const [groupList, proofCheck] = await Promise.all([
                askedUntil(
                  () => madeMs !== undefined,
                  async () => (await fetch(`${server!.origin}/api/groups/${groupId}`)).arrayBuffer(),
                ),
                askedUntil(
                  () => madeMs !== undefined,
                  () => verifyMembershipProof(proof, expected),
                ),
              ]);
              expect(await making).toEqual({ root, size: members });
              return { groupList, proofCheck };
            });
            starts.push({
              treeFrom: from,
              thread,
              treeMadeMs: round(madeMs!),
              ...start.result,
              threadLateMaxMs: start.thread.lateMs.max,
            });
          }
        }
        buildTreesWith(buildTreeOffThread, readTree);

        const result = {
          members,
          starts,
          coldRebuild: {
            ms: Math.round(coldMs),
            threadLateMaxMs: cold.thread.lateMs.max,
            answeredMeanwhile: { requests: answeredMs.length, slowestMs: Math.round(Math.max(...answeredMs)) },
            readLeavesMs: Math.round(readMs),
            hashLeavesMs: Math.round(hashMs),
            withTreeKeptMs: round(keptMs),
          },
          groupAnswer: {
            megabytes: round(body.length / 1e6, 2),
            gzipMegabytes: round(gzipSync(body).length / 1e6, 2),
            first: answers[0],
            second: answers[1],
          },
        };
        results.push(result);
        console.log("LOAD_BENCH group " + JSON.stringify(result));
      }
      const output = process.env["BENCH_LOAD_OUTPUT"];
      if (output) await writeFile(output.replace(/(\.json)?$/, "-groups$1"), JSON.stringify(results, null, 2) + "\n");
    } finally {
      await heavyWork.close();
      await linked.close();
      await h.close();
    }
  },
  60 * 60_000,
);
