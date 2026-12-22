// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  EXPLORE_DEFAULTS,
  ensureTicketEpochs,
  runExploreSnapshot,
  runGroupBatch,
  today,
  type ExploreParams,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, type Member } from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("Explore: gaining momentum from the daily snapshot", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let author: Member;
  const ids: Record<string, string> = {};

  /** Appends `count` entries to a petition's public submissions log on `daysAgo` days before today. */
  const received = async (slug: string, daysAgo: number, count: number) => {
    const day = addDays(today(harness.context), -daysAgo);
    for (let index = 0; index < count; index++)
      await harness.database.sql`insert into submissions_log (petition_id, seq, ciphertext_hash, entry_hash, day)
        values (${ids[slug]!},
          (select coalesce(max(seq), 0) + 1 from submissions_log where petition_id = ${ids[slug]!}),
          ${randomBytes(32)}, ${randomBytes(32)}, ${day})`;
  };
  const order = async (params: Partial<ExploreParams> = {}) =>
    (
      await harness.context.storage.explorePetitions({
        ...EXPLORE_DEFAULTS,
        status: "all",
        ...params,
        today: today(harness.context),
        pageSize: 20,
      })
    ).rows.map((row) => row.slug);

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await runGroupBatch(harness.context);
    for (const slug of [
      "vazia-antiga",
      "inativa",
      "a-descer",
      "pequena-nova",
      "grande-estavel",
      "a-crescer",
      "vazia-nova",
    ]) {
      ids[slug] = (await publish(harness, author, { slug, closesInDays: 60 })).petitionId;
      harness.clock.advanceDays(1);
    }
    // Publication entries (the author's own signature) now lie outside the six-day window.
    harness.clock.advanceDays(10);
    const recentAndPrevious: Record<string, [number, number]> = {
      "a-crescer": [10, 2],
      "grande-estavel": [300, 300],
      "pequena-nova": [1, 0],
      "a-descer": [500, 1000],
      inativa: [0, 50],
    };
    for (const [slug, [recent, previous]] of Object.entries(recentAndPrevious)) {
      await received(slug, 1, recent);
      await received(slug, 5, previous);
    }
    // Today's entries are not a complete day and must not count.
    await received("vazia-nova", 0, 40);
    expect(await runExploreSnapshot(harness.context)).toBe(true);

    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp(dependencies);
  });
  afterAll(() => harness.close());

  it("orders by the formula, with every petition receiving signatures before those receiving none", async () => {
    expect(await order()).toEqual([
      "a-crescer",
      "grande-estavel",
      "pequena-nova",
      // Negative score, but still receiving: never below an empty petition.
      "a-descer",
      // No signatures in the last three complete days: newest first, whatever the score.
      "vazia-nova",
      "inativa",
      "vazia-antiga",
    ]);
  });

  it("stays the same for the whole day, whatever arrives", async () => {
    await received("vazia-antiga", 0, 1000);
    expect(await runExploreSnapshot(harness.context)).toBe(false);
    expect((await order())[0]).toBe("a-crescer");
  });

  it("orders 'most received' by the snapshot's totals", async () => {
    const most = await order({ order: "received" });
    expect(most.slice(0, 2)).toEqual(["a-descer", "grande-estavel"]);
  });

  it("includes a petition published after the snapshot, and hides one at read time", async () => {
    const late = await publish(harness, author, { slug: "publicada-hoje", closesInDays: 60 });
    expect(await order()).toContain("publicada-hoje");
    expect((await order()).indexOf("publicada-hoje")).toBeGreaterThan((await order()).indexOf("a-descer"));
    const row = (await harness.context.storage.getPetition(late.petitionId))!;
    await harness.context.storage.updateLifecycle(row.id, { ...row, state: "draft" });
    expect(await order()).not.toContain("publicada-hoje");
  });

  it("explains today's order behind the list and shows the leading petition's recent signatures, not its score", async () => {
    const page = await (await app.request("/")).text();
    expect(page).toContain("Ordem de hoje (");
    expect(page).toContain("Sobre esta lista");
    // The leading petition shows signatures received in the last three days; the ranking score stays private.
    expect(page).toContain("+10 em 3 dias");
    expect(page).not.toMatch(/score|pontuação/i);
  });

  it("uses the latest snapshot, with its day, until the next one is computed", async () => {
    harness.clock.advanceDays(1);
    const page = await (await app.request("/?estado=todas")).text();
    expect(page).toContain("Ordem de ");
    expect(page).not.toContain("Ordem de hoje");
    expect(await runExploreSnapshot(harness.context)).toBe(true);
    expect(await (await app.request("/?estado=todas")).text()).toContain("Ordem de hoje");
  });

  it("keeps a week of snapshots", async () => {
    harness.clock.advanceDays(9);
    await runExploreSnapshot(harness.context);
    const [row] = await harness.database.sql<
      { days: number }[]
    >`select count(distinct day)::int as days from explore_snapshot`;
    expect(row?.days).toBe(1);
  });
});
