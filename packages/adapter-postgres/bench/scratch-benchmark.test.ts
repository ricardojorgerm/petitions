// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Storage-path benchmark for scratch intake and publication, skipped in the ordinary suite; run it with
 * `pnpm bench:scratch` against disposable test databases only. It measures the server's commit path, not proof
 * checking: the synthetic signatures carry no proof, and one real signature sizes the load.
 *
 * Settings: BENCH_MODES (local,pair,quorum: one, two and three nodes, a copy of every shard on each), BENCH_SEQUENTIAL (1500), BENCH_CONCURRENT (1000), BENCH_SHARD_FILL
 * (4000; 0 to skip), BENCH_SHARD_PREFILL (2000), BENCH_SHARD_CONCURRENT (400), BENCH_DRAIN_SIGNATURES (3500),
 * BENCH_SIGN_DURING (0; 1 signs once on every shard between publication's two seals), BENCH_OUTPUT (file for the JSON).
 */
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { currentEpoch, type IntakeOperation } from "@petitions/core";
import { fromBase64Url, randomBytes, toHex } from "@petitions/crypto";
import { createSplitPublication, type SplitPublication } from "../src/publication.ts";
import type { ScratchNode } from "../src/scratch.ts";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  hasScratchJournals,
  joinScratchNodes,
  linkInProcess,
  scratchJournal,
  settleScratchNodes,
} from "@petitions/test-helpers/integration/scratch";
import { summary } from "@petitions/test-helpers/measure";
import {
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";

const setting = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const voterCount = { local: 0, pair: 1, quorum: 2 } as const;
type Mode = keyof typeof voterCount;

/**
 * Runs `work` on `storeCount` nodes that keep `copies` of every shard, with a published petition and a way to
 * accept synthetic signatures as `submitSignature` does after its checks.
 */
async function withNodes<Result>(
  storeCount: number,
  copies: number,
  work: (bench: {
    h: TestHarness;
    petition: PublishedPetition;
    split: SplitPublication;
    others: ScratchNode[];
    ciphertextBytes: number;
    realSubmitMs: number;
    load(
      total: number,
      workers: number,
      firstByte?: () => number,
    ): Promise<{ samples: number[]; refused: number; firstRefusal: string | undefined; perSecond: number }>;
  }) => Promise<Result>,
): Promise<Result> {
  const h = await createHarness();
  const main = h.database.sql;
  const journals = await Promise.all(Array.from({ length: storeCount }, () => scratchJournal()));
  let closeNode = async () => {};
  try {
    const author = await registerMember(h);
    const signer = await registerMember(h);
    // A third member: the anonymity floor counts logged members.
    await registerMember(h);
    await h.closeSlot();
    const petition = await publish(h, author, { slug: "scratch-benchmark" });
    await h.closeSlot();
    // One node per journal, every shard on every node: the nodes' calls are written and read as on the link, with
    // no network between them (`pnpm bench:scratch-signing` measures the link over HTTP).
    const link = linkInProcess();
    const addressOf = (index: number) => `store-${index}`;
    const node = { main, context: h.context, copies };
    const split = await createSplitPublication({
      ...node,
      journal: journals[0]!,
      address: addressOf(0),
      transport: link.transport,
    });
    closeNode = () => split.node.close();
    link.listen(addressOf(0), split.node);
    const others = await joinScratchNodes(node, journals.slice(1), link, (index) => addressOf(index + 1));
    await settleScratchNodes([split.node, ...others]);
    await split.publish(h.context);
    h.context.intake = split.intake;
    const slotMinutes = h.context.settings().slotMinutes;
    const epoch = (await currentEpoch(h.context))!;

    // One real signature: proof checking included, and the sizes the synthetic load copies.
    const signed = await prepareSignature(h, signer, petition, { fullName: "Synthetic benchmark signer" });
    const realStarted = performance.now();
    expect(await submitBody(h, signed.body)).toMatchObject({ ok: true });
    const realSubmitMs = Math.round(performance.now() - realStarted);
    const ciphertextBytes = fromBase64Url(signed.body.ciphertext).length;
    const versionHash = fromBase64Url(signed.body.versionHash);

    function synthetic(firstByte?: number): Extract<IntakeOperation, { kind: "submission" }> {
      const ticketHash = randomBytes(32);
      if (firstByte !== undefined) ticketHash[0] = firstByte;
      const ciphertext = randomBytes(ciphertextBytes);
      const submissionHash = randomBytes(32);
      const now = h.clock.now();
      return {
        kind: "submission",
        id: toHex(submissionHash),
        slotNo: Math.floor(now.getTime() / (slotMinutes * 60_000)),
        slotMinutes,
        ticketHash,
        epochId: epoch.epochId,
        ciphertextHash: new Uint8Array(createHash("sha256").update(ciphertext).digest()),
        row: {
          id: randomUUID(),
          petitionId: petition.petitionId,
          versionHash,
          ciphertext,
          // HPKE-sealed nullifier, root and record hash: about this size in a real row.
          sealedStatement: randomBytes(304),
          submissionHash,
          exportNo: null,
          receivedDay: now.toISOString().slice(0, 10),
        },
      };
    }

    /** Models the transaction after submission checks, using a shared intake lock when available. */
    async function accept(operation: IntakeOperation & { kind: "submission" }): Promise<number> {
      const started = performance.now();
      await h.context.storage.transaction(async (transaction) => {
        const shared = (transaction as { lockAnonymousIntakeShared?: () => Promise<void> }).lockAnonymousIntakeShared;
        await (shared ? shared() : transaction.lockAnonymousIntake());
        await transaction.lockPetition(petition.petitionId, "share");
        if (await transaction.isTicketSpent(operation.ticketHash)) throw new Error("synthetic ticket collision");
        const outcome = await h.context.intake.accept(operation, transaction);
        if (outcome !== "accepted") throw new Error(`synthetic operation was ${outcome}`);
      });
      return performance.now() - started;
    }

    async function load(total: number, workers: number, firstByte?: () => number) {
      const samples: number[] = [];
      let refused = 0;
      let firstRefusal: string | undefined;
      let next = 0;
      const started = performance.now();
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (next++ < total && !firstRefusal) {
            try {
              samples.push(await accept(synthetic(firstByte?.())));
            } catch (error) {
              refused++;
              firstRefusal ??= error instanceof Error ? `${error.constructor.name}: ${error.message}` : "error";
            }
          }
        }),
      );
      const seconds = (performance.now() - started) / 1000;
      return { samples, refused, firstRefusal, perSecond: Math.round(samples.length / seconds) };
    }

    return await work({ h, petition, split, others, ciphertextBytes, realSubmitMs, load });
  } finally {
    await closeNode();
    await h.close();
  }
}

const measure = (mode: Mode) =>
  withNodes(1 + voterCount[mode], 1 + voterCount[mode], async (bench) => {
    const { h, petition, split, ciphertextBytes, realSubmitMs, load } = bench;
    const main = h.database.sql;
    const slotMinutes = h.context.settings().slotMinutes;

    // 1. One writer, queue growing: the cost of rewriting the snapshot as it fills.
    const sequential = await load(setting("BENCH_SEQUENTIAL", 1500), 1);
    const tenth = Math.max(1, Math.floor(sequential.samples.length / 10));

    // 2. Several writers at once: what the locks and the store allow in parallel.
    const concurrent: Record<string, unknown> = {};
    for (const workers of [4, 8]) {
      const run = await load(setting("BENCH_CONCURRENT", 1000), workers);
      concurrent[`workers${workers}`] = { perSecond: run.perSecond, refused: run.refused, ...summary(run.samples) };
    }

    // 3. Publication of everything accepted so far, and how long signing is held up meanwhile.
    const before = await h.database.countSubmissions(petition.petitionId);
    h.clock.advanceMinutes(slotMinutes);
    let publishing = true;
    const stalls: number[] = [];
    const lockWaits: number[] = [];
    const probe = (async () => {
      while (publishing) {
        const started = performance.now();
        await main.begin(async (tx) => {
          const lockStarted = performance.now();
          await tx`select pg_advisory_xact_lock_shared(hashtextextended(current_schema() || ':anonymous-intake', 0))`;
          lockWaits.push(performance.now() - lockStarted);
        });
        stalls.push(performance.now() - started);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    // Optionally one signature on every submission shard between publication's two seals, as steady signing does;
    // the second seal is under main's lock.
    if (process.env["BENCH_SIGN_DURING"] === "1") {
      const seal = split.intake.seal;
      let prepared = false;
      split.intake.seal = async (cutoff, storage) => {
        const sealed = await seal(cutoff, storage);
        if (!prepared) {
          prepared = true;
          let shard = 0;
          await load(16, 16, () => shard++ << 4);
        }
        return sealed;
      };
    }
    const publishStarted = performance.now();
    const [publication, lockProbe] = await Promise.allSettled([
      split
        .publish(h.context)
        .then(() => Math.round(performance.now() - publishStarted))
        .finally(() => {
          publishing = false;
        }),
      probe,
    ]);
    if (publication.status === "rejected") throw publication.reason;
    if (lockProbe.status === "rejected") throw lockProbe.reason;
    const publishMs = publication.value;
    const imported = (await h.database.countSubmissions(petition.petitionId)) - before;

    // 4. One hot shard. Fill it most of the way with one writer, then let eight writers contend for it:
    // the case write coalescing is for. Then one writer again until the shard refuses: its capacity.
    const fillLimit = setting("BENCH_SHARD_FILL", 4000);
    const inShardZero = () => Math.floor(Math.random() * 16);
    const prefill = fillLimit
      ? await load(Math.min(fillLimit, setting("BENCH_SHARD_PREFILL", 2000)), 1, inShardZero)
      : undefined;
    const hot =
      prefill && !prefill.refused ? await load(setting("BENCH_SHARD_CONCURRENT", 400), 8, inShardZero) : undefined;
    const rest =
      prefill && !prefill.refused && !hot?.refused
        ? await load(fillLimit - prefill.samples.length - (hot?.samples.length ?? 0), 1, inShardZero)
        : undefined;
    const fill = prefill && {
      samples: [...prefill.samples, ...(hot?.samples ?? []), ...(rest?.samples ?? [])],
      firstRefusal: prefill.firstRefusal ?? hot?.firstRefusal ?? rest?.firstRefusal,
      lastWrites: (rest?.samples.length ? rest : prefill).samples,
    };

    return {
      mode,
      ciphertextBytes,
      realSubmitMs,
      sequential: {
        perSecond: sequential.perSecond,
        refused: sequential.refused,
        all: summary(sequential.samples),
        firstTenth: summary(sequential.samples.slice(0, tenth)),
        lastTenth: summary(sequential.samples.slice(-tenth)),
      },
      concurrent,
      publication: {
        imported,
        publishMs,
        importedPerSecond: Math.round(imported / (publishMs / 1000)),
        longestSigningStallMs: Math.round(Math.max(0, ...stalls)),
        signingLockWaitMs: summary(lockWaits),
        phases: split.lastPublicationTiming?.(),
      },
      ...(fill
        ? {
            oneShard: {
              acceptedBeforeRefusal: fill.samples.length,
              refusal: fill.firstRefusal ?? "none within the limit",
              oneWriterNearlyFull: summary(fill.lastWrites.slice(-Math.max(1, Math.floor(fill.lastWrites.length / 2)))),
              ...(hot
                ? { eightWriters: { perSecond: hot.perSecond, refused: hot.refused, ...summary(hot.samples) } }
                : {}),
            },
          }
        : {}),
    };
  });

/**
 * How long a node takes to leave with `signatures` acknowledged and unpublished on three nodes: it hands over the
 * shards it owns and waits until what it held is on `copies` other stores. The other nodes run their step every
 * five seconds, as servers do.
 */
const measureDrain = (copies: number, signatures: number) =>
  withNodes(3, copies, async ({ split, others, load }) => {
    const loaded = await load(signatures, 8);
    const staying = [split.node, others[1]!];
    const upkeep = setInterval(() => void Promise.allSettled(staying.map((node) => node.reconcile())), 5_000);
    try {
      const started = performance.now();
      const outcome = await others[0]!.leave();
      return { copies, signatures: loaded.samples.length, outcome, drainMs: Math.round(performance.now() - started) };
    } finally {
      clearInterval(upkeep);
    }
  });

it.skipIf(process.env["BENCH_SCRATCH"] !== "1" || !hasScratchJournals)(
  "measures scratch acceptance and publication",
  async () => {
    const modes = (process.env["BENCH_MODES"] ?? "local,pair,quorum")
      .split(",")
      .filter((mode): mode is Mode => mode in voterCount);
    const results: unknown[] = [];
    for (const mode of modes) {
      const result = await measure(mode);
      results.push(result);
      console.log("SCRATCH_BENCH " + JSON.stringify(result));
    }
    for (const copies of [1, 2]) {
      const drained = await measureDrain(copies, setting("BENCH_DRAIN_SIGNATURES", 3500));
      results.push(drained);
      console.log("SCRATCH_BENCH_DRAIN " + JSON.stringify(drained));
    }
    expect(results.length).toBeGreaterThan(0);
    if (process.env["BENCH_OUTPUT"]) writeFileSync(process.env["BENCH_OUTPUT"], JSON.stringify(results, null, 2));
  },
  30 * 60_000,
);
