// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The settings public reads see: the anonymity floor and the slot length recorded with the cutoff they read,
 * from the same snapshot, while the writer's settings may already follow a newer epoch.
 */
import { expect, it } from "vitest";
import {
  bootSettings,
  changeLimits,
  createSettingsCell,
  currentLimits,
  ensureTicketEpochs,
  withSettings,
} from "@petitions/core";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { createHarness, testConfig, noChallenge } from "@petitions/test-helpers/integration/harness";
import { attachSplitPublication, type ServerDependencies } from "../src/dependencies.ts";

it("public reads see the published floor and slot length, and the writer's floor before any is published", () => {
  const config = testConfig({ anonymityFloor: 10 });
  const writer = { config, ...createSettingsCell(bootSettings(config)) };
  const dependencies = { config, context: writer } as unknown as ServerDependencies;
  let publishedSlot = 15;
  let publishedFloor: number | undefined;
  const split = {
    publicSlotMinutes: () => publishedSlot,
    publicAnonymityFloor: () => publishedFloor,
  };
  attachSplitPublication(dependencies, split as unknown as Parameters<typeof attachSplitPublication>[1]);
  const published = dependencies.publicContext!;
  expect(published.settings().anonymityFloor).toBe(10);
  expect(published.config).toBe(config);
  // A new epoch gives the writer new settings; their floor and slot length are public only once published.
  writer.adoptSettings(
    withSettings(writer.settings(), { anonymityFloor: 25, slotMinutes: 30, timeZone: "Asia/Tokyo" }),
  );
  publishedFloor = 10;
  expect(published.settings().anonymityFloor).toBe(10);
  expect(published.settings().slotMinutes).toBe(15);
  // The rest is the writer's.
  expect(published.settings().timeZone).toBe("Asia/Tokyo");
  publishedFloor = 25;
  publishedSlot = 30;
  expect(published.settings().anonymityFloor).toBe(25);
  expect(published.settings().slotMinutes).toBe(30);
  // A snapshot read earlier stays as it was read.
  const held = published.settings();
  publishedSlot = 60;
  expect(held.slotMinutes).toBe(30);
  expect(published.settings().slotMinutes).toBe(60);
  expect(Object.isFrozen(held)).toBe(true);
});

it.skipIf(!hasScratchJournals)(
  "a replica still on an earlier cutoff serves that cutoff's floor, not the newer epoch's",
  async () => {
    const h = await createHarness({ anonymityFloor: 3 });
    const main = h.database.sql;
    try {
      await ensureTicketEpochs(h.context);
      const split = await splitPublication({ main, context: h.context });
      const dependencies = { config: h.context.config, context: h.context } as unknown as ServerDependencies;
      attachSplitPublication(dependencies, split);
      const publicContext = dependencies.publicContext!;
      const marker = async () =>
        (
          await main<{ cutoff: Date; anonymityFloor: number }[]>`
          select cutoff, anonymity_floor from publication_state where singleton`
        )[0]!;
      const seen = () =>
        split.readSnapshot(async () => ({
          floor: publicContext.settings().anonymityFloor,
          cutoff: publicContext.clock.now(),
        }));

      await split.publish(h.context);
      const earlier = await marker();
      expect(earlier.anonymityFloor).toBe(3);

      // The epoch after next takes a floor of 5; two epochs on, a publication starts it.
      const { values, revision } = await currentLimits(h.context);
      expect(
        (
          await changeLimits(h.context, {
            values: { ...values, nextProtocol: { ...values.nextProtocol, anonymityFloor: 5 } },
            expectedRevision: revision,
            credentialId: "admin",
            evidence: "{}",
            claim: noChallenge,
          })
        ).ok,
      ).toBe(true);
      const days = h.context.config.windows.ticketEpochIssuanceDays;
      h.clock.advanceDays(days);
      await ensureTicketEpochs(h.context);
      h.clock.advanceDays(days);
      await split.publish(h.context);
      expect(h.context.settings().anonymityFloor).toBe(5);
      expect((await marker()).anonymityFloor).toBe(5);
      expect((await seen()).floor).toBe(5);

      // What a replica that has not yet replayed that commit holds: the earlier marker.
      await main`update publication_state set cutoff = ${earlier.cutoff}, intake_replay_floor = ${earlier.cutoff},
        anonymity_floor = ${earlier.anonymityFloor} where singleton`;
      expect(await seen()).toEqual({ floor: 3, cutoff: earlier.cutoff });
      expect(h.context.settings().anonymityFloor).toBe(5);
    } finally {
      await h.close();
    }
  },
);
