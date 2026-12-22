// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How long a signer waits for the answer to a signature, over real HTTP, by where the signature's shard is: on the
 * server that received it, on another server (the forward over the link), and on another server that also copies
 * it to one and to two more. Skipped in the ordinary suite; run it with `pnpm bench:scratch-signing` against three
 * disposable scratch servers. Each case is measured with the response floor (BENCH_SIGNING_FLOOR_MS, 1500) and
 * without it, which shows what the floor has to cover.
 *
 * Settings: BENCH_SIGNING_SAMPLES (24), BENCH_SIGNING_FLOOR_MS (1500), BENCH_SIGNING_OUTPUT (file for the JSON).
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { PlacementRule } from "@petitions/adapter-postgres";
import { prepareSignature, publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { summary } from "@petitions/test-helpers/measure";
import { hasScratchJournals } from "@petitions/test-helpers/integration/scratch";
import { startLinkedServers } from "../test/linked-servers.ts";

/** Where every shard is in each case: `owner` and `holders` are positions among the servers; signatures enter at 0. */
const CASES = {
  local: { owner: 0, holders: [] },
  forwarded: { owner: 1, holders: [] },
  forwardedWithOneCopy: { owner: 1, holders: [2] },
  forwardedWithTwoCopies: { owner: 1, holders: [2, 0] },
} as const;

async function measure(floorMs: number, count: number) {
  const h = await createHarness({
    submission: { responseFloorMilliseconds: floorMs },
    rateLimits: { requestsPerIpPerMinute: 10_000 },
  });
  let placed: (typeof CASES)[keyof typeof CASES] = CASES.local;
  let nodes: string[] = [];
  // Every shard where the case says, whatever the nodes present.
  const place: PlacementRule = () =>
    new Map(
      Array.from({ length: 18 }, (_, shard) => [shard, [placed.owner, ...placed.holders].map((at) => nodes[at]!)]),
    );
  const linked = await startLinkedServers(h, 3, { copies: 3, place });
  try {
    nodes = linked.servers.map(({ split }) => split.node.id);
    const author = await registerMember(h);
    const signer = await registerMember(h);
    await registerMember(h);
    await h.closeSlot();
    const petition = await publish(h, author, { slug: "bench-" + randomUUID().slice(0, 8) });
    await h.closeSlot();
    const [entry] = linked.servers;
    await entry!.split.publish(entry!.context);
    const before = await h.database.countSubmissions(petition.petitionId);

    const results: Record<string, unknown> = {};
    for (const [name, where] of Object.entries(CASES)) {
      placed = where;
      const settleStarted = performance.now();
      await linked.settle();
      const placedInMs = Math.round(performance.now() - settleStarted);
      const bodies: string[] = [];
      for (let index = 0; index < count; index++) {
        const { body } = await prepareSignature(h, signer, petition, { fullName: "Synthetic benchmark signer" });
        bodies.push(JSON.stringify(body));
      }
      const timed = async (body: string) => {
        const started = performance.now();
        const response = await linked.submit(entry!, body);
        return { status: response.status, ms: performance.now() - started };
      };
      // One at a time, then all at once: a lone request, and requests that share a shard's write.
      const alone = [];
      for (const body of bodies.slice(0, count / 2)) alone.push(await timed(body));
      const together = await Promise.all(bodies.slice(count / 2).map(timed));
      for (const answer of [...alone, ...together]) expect(answer.status).toBe(200);
      results[name] = {
        placedInMs,
        oneAtATimeMs: summary(alone.map(({ ms }) => ms)),
        togetherMs: summary(together.map(({ ms }) => ms)),
      };
    }

    h.clock.advanceMinutes(h.context.settings().slotMinutes);
    await entry!.split.publish(entry!.context);
    expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + count * Object.keys(CASES).length);
    return results;
  } finally {
    await linked.close();
    await h.close();
  }
}

it.skipIf(process.env["BENCH_SCRATCH_SIGNING"] !== "1")(
  "measures a signature's answer over HTTP when its shard is here, on another server, and copied to more",
  async () => {
    if (!hasScratchJournals) throw new Error("The signing benchmark requires a disposable test Valkey");
    const count = Number(process.env["BENCH_SIGNING_SAMPLES"] ?? 24);
    if (!Number.isInteger(count) || count < 2 || count > 100) throw new Error("Set BENCH_SIGNING_SAMPLES to 2–100");
    const floorMs = Number(process.env["BENCH_SIGNING_FLOOR_MS"] ?? 1500);
    const report = JSON.stringify(
      { floorMs, withFloor: await measure(floorMs, count), withoutFloor: await measure(0, count) },
      null,
      2,
    );
    const output = process.env["BENCH_SIGNING_OUTPUT"];
    if (output) await writeFile(output, report + "\n");
    console.log("SCRATCH_SIGNING_BENCH " + report);
  },
  15 * 60_000,
);
