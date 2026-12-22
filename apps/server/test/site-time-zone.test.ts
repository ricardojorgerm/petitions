// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { randomBytes } from "@petitions/crypto";
import {
  changeLimits,
  currentLimits,
  ensureTicketEpochs,
  runGroupBatch,
  schedulerTick,
  toDayString,
  today,
} from "@petitions/core";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { attachSplitPublication, buildDependencies } from "../src/dependencies.ts";
import { buildPetitionViewModel } from "../src/routes/pages.ts";

describe("the site's day follows the time zone, ahead of UTC and behind it", () => {
  let harness: TestHarness;
  let author: Member;
  let early: PublishedPetition;
  let late: PublishedPetition;
  const at = (iso: string) => (harness.clock.current = new Date(iso));
  const state = async (petition: PublishedPetition) =>
    (await harness.context.storage.getPetition(petition.petitionId))!.state;
  const place = async (day: string) => {
    const tag = randomBytes(32);
    expect(await harness.context.storage.spendBudget("withdrawal-place", tag, day, 1)).toBe(true);
    return async () => (await harness.context.storage.budgetSpent("withdrawal-place", tag, day)) > 0;
  };

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    await registerMember(harness);
    await registerMember(harness);
    await openLog(harness);
    early = await publish(harness, author, { closesInDays: 3 });
    late = await publish(harness, author, { closesInDays: 5 });
  });
  afterAll(() => harness.close());

  it("ahead (Tokyo, UTC+9): the new day starts at local midnight, while UTC is still on the old one", async () => {
    harness.changeSettings({ timeZone: "Asia/Tokyo" });
    at("2026-10-28T14:55:00Z");
    expect(today(harness.context)).toBe("2026-10-28");
    await schedulerTick(harness.context);
    expect(await state(early)).toBe("open");

    at("2026-10-28T15:01:00Z");
    expect(today(harness.context)).toBe("2026-10-29");
    const yesterdays = await place("2026-10-28");
    const todays = await place("2026-10-29");
    await registerMember(harness);
    await runGroupBatch(harness.context);
    await schedulerTick(harness.context);
    // Its last day ended at Tokyo's midnight; yesterday's withdrawal places go, today's stay.
    expect(await state(early)).toBe("closed");
    expect(await state(late)).toBe("open");
    expect(await yesterdays()).toBe(false);
    expect(await todays()).toBe(true);

    // A slot's entries carry the site's day; the slot itself is still counted from the Unix epoch.
    await harness.closeSlot();
    const entries = await harness.context.storage.listTransparency(0, 10_000);
    const roots = entries.filter((entry) => entry.kind === "group-roots").at(-1)!;
    expect(roots.day).toBe("2026-10-29");
    const payload = (JSON.parse(roots.payload) as { data: { slot: number; slotMinutes: number } }).data;
    expect(new Date(payload.slot * payload.slotMinutes * 60_000).toISOString()).toBe("2026-10-28T15:00:00.000Z");

    // Ticket epoch ids stay UTC days on the epoch grid: the browser reads them as UTC midnight.
    await ensureTicketEpochs(harness.context);
    const length = harness.context.config.windows.ticketEpochIssuanceDays * 86_400_000;
    for (const key of await harness.context.storage.listTicketKeys()) {
      expect(key.epochId).toBe(toDayString(key.issueFrom));
      expect(Date.parse(`${key.epochId}T00:00:00Z`) % length).toBe(0);
    }
  });

  it("behind (Los Angeles, UTC−7 in October): the old day lasts until local midnight, past UTC's", async () => {
    harness.changeSettings({ timeZone: "America/Los_Angeles" });
    at("2026-10-31T06:55:00Z");
    expect(today(harness.context)).toBe("2026-10-30");
    const todays = await place("2026-10-30");
    await schedulerTick(harness.context);
    // UTC is already on the 31st: the cleanup must not take the site's current day for yesterday.
    expect(await todays()).toBe(true);
    expect(await state(late)).toBe("open");

    at("2026-10-31T07:01:00Z");
    expect(today(harness.context)).toBe("2026-10-31");
    await schedulerTick(harness.context);
    expect(await state(late)).toBe("closed");
    expect(await todays()).toBe(false);
  });
});

describe("the server keeps the administrator's time zone for both its contexts", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(() => harness.close());

  it("starts from the region's zone and follows a change at once", async () => {
    const author = await registerMember(harness);
    await registerMember(harness);
    await registerMember(harness);
    await openLog(harness);
    const published = await publish(harness, author, { closesInDays: 5 });
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    // 15:30 UTC is 15:30 in Lisbon and 00:30 the next day in Tokyo.
    harness.clock.current = new Date("2026-10-25T15:30:00Z");
    expect(dependencies.context.settings().timeZone).toBe("Europe/Lisbon");
    expect(today(dependencies.context)).toBe("2026-10-25");

    const current = await currentLimits(dependencies.context);
    const changed = await changeLimits(dependencies.context, {
      values: { ...current.values, timeZone: "Asia/Tokyo" },
      expectedRevision: current.revision,
      credentialId: "admin",
      evidence: "{}",
      claim: noChallenge,
    });
    expect(changed.ok).toBe(true);
    await dependencies.refreshLimits();
    expect(today(dependencies.context)).toBe("2026-10-26");

    // The petition page's day labels stay on while the published day is the site's day now.
    const petition = (await harness.context.storage.getPetition(published.petitionId))!;
    const version = (await harness.context.storage.getPetitionVersion(published.petitionId))!;
    const model = await buildPetitionViewModel(dependencies, petition, JSON.parse(version.document!));
    expect(model.currentDay).toBe("2026-10-26");
    expect(model.relativeDays).toBe(true);

    // The public context reads its own clock, with the same rule and the zone in force.
    attachSplitPublication(dependencies, {
      publicStorage: harness.context.storage,
      publicClock: { now: () => new Date("2026-10-25T14:30:00Z") },
      publicSlotMinutes: () => 15,
      publicAnonymityFloor: () => undefined,
    } as never);
    expect(today(dependencies.publicContext!)).toBe("2026-10-25");
    harness.clock.current = new Date("2026-10-25T16:00:00Z");
    const again = await currentLimits(dependencies.context);
    await changeLimits(dependencies.context, {
      values: { ...again.values, timeZone: "Pacific/Kiritimati" },
      expectedRevision: again.revision,
      credentialId: "admin",
      evidence: "{}",
      claim: noChallenge,
    });
    await dependencies.refreshLimits();
    // Kiritimati is UTC+14: 14:30 UTC there is already the next day.
    expect(today(dependencies.publicContext!)).toBe("2026-10-26");

    // A stored zone this runtime does not know (a later one might drop a name) must not stop the site: the
    // region's zone stands in.
    const stored = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({
      ...stored,
      values: { ...stored.values, timeZone: "Atlantis/Lost" },
    });
    await dependencies.refreshLimits();
    expect(dependencies.context.settings().timeZone).toBe("Europe/Lisbon");
    expect(today(dependencies.context)).toBe("2026-10-25");
  });
});
