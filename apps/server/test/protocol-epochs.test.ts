// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyEpochProtocol,
  changeLimits,
  currentLimits,
  ensureTicketEpochs,
  schedulerTick,
  type LimitValues,
} from "@petitions/core";
import { createHarness, type TestHarness, noChallenge, logged } from "@petitions/test-helpers/integration/harness";

describe("protocol parameters change only at a ticket epoch boundary", () => {
  let harness: TestHarness;
  const change = async (values: LimitValues, expectedRevision: number) =>
    changeLimits(harness.context, {
      values,
      expectedRevision,
      credentialId: "admin",
      evidence: "{}",
      claim: noChallenge,
    });

  beforeAll(async () => {
    harness = await createHarness({ anonymityFloor: 3 });
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());

  it("keeps the current and announced epochs as they are; the next epoch made takes the change", async () => {
    const before = await harness.context.storage.listTicketKeys();
    expect(before.map((key) => key.protocol?.anonymityFloor)).toEqual([3, 3]);
    const { values, revision } = await currentLimits(harness.context);
    expect(values.nextProtocol).toEqual({
      anonymityFloor: 3,
      slotMinutes: 15,
      ticketsPerDevicePerWeek: harness.context.settings().ticketsPerDevicePerWeek,
      ticketSlotsPerAccount: harness.context.settings().ticketSlotsPerAccount,
    });
    // A slot that does not divide a day, or is longer than the shortest email delay, is refused.
    for (const slotMinutes of [7, 480])
      expect(await change({ ...values, nextProtocol: { ...values.nextProtocol, slotMinutes } }, revision)).toEqual({
        ok: false,
        error: "request-invalid",
      });
    const next = { ...values.nextProtocol, anonymityFloor: 5, slotMinutes: 10 };
    expect((await change({ ...values, nextProtocol: next }, revision)).ok).toBe(true);

    // Nothing changes now: both epochs already exist, and the config in force is the current epoch's.
    await schedulerTick(harness.context);
    expect(harness.context.settings().anonymityFloor).toBe(3);
    expect((await harness.context.storage.listTicketKeys()).map((key) => key.protocol?.anonymityFloor)).toEqual([3, 3]);

    // A week on, the epoch after next is made with the change, announced with its key.
    harness.clock.advanceDays(harness.context.config.windows.ticketEpochIssuanceDays);
    await ensureTicketEpochs(harness.context);
    const keys = await harness.context.storage.listTicketKeys();
    const made = keys.find((key) => !before.some((earlier) => earlier.epochId === key.epochId))!;
    // With the size of its keys, which the log fixes for the browser.
    expect(made.protocol).toEqual({ ...next, ticketKeyBits: 3072 });
    await harness.closeSlot();
    const announced = await logged<{ epochId: string; protocol: unknown }>(harness, "ticket-key");
    expect(announced.find((entry) => entry.epochId === made.epochId)!.protocol).toEqual(made.protocol);

    // It applies when that epoch begins, and not before.
    await applyEpochProtocol(harness.context);
    expect(harness.context.settings().anonymityFloor).toBe(3);
    harness.clock.advanceDays(harness.context.config.windows.ticketEpochIssuanceDays);
    await applyEpochProtocol(harness.context);
    expect(harness.context.settings().anonymityFloor).toBe(5);
    expect(harness.context.settings().slotMinutes).toBe(10);
  });
  it("keeps announced epoch parameters frozen when configuration changes", async () => {
    const before = await harness.context.storage.listTicketKeys();

    harness.changeSettings({ anonymityFloor: 100 });
    await ensureTicketEpochs(harness.context);
    for (const key of before)
      expect((await harness.context.storage.getTicketKey(key.epochId))!.protocol).toEqual(key.protocol);
  });
});
