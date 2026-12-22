// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { KEY_PURPOSES, PublicEpochCache, type TicketKeyRow } from "../src/index.ts";
import { publicEpoch } from "../src/services/membership/epoch-keys.ts";

const SLOT_MINUTES = 15;
const slotStartsAt = new Date("2026-12-07T10:00:00.000Z");
const nextSlotStartsAt = new Date("2026-12-07T10:15:00.000Z");
const before = (instant: Date) => new Date(instant.getTime() - 1);

function epochRow(change: Partial<TicketKeyRow> = {}): TicketKeyRow {
  const key = { publicKeySpki: new Uint8Array([1, 2, 3]), privateKeySealed: new Uint8Array([9, 9, 9]) };
  return {
    epochId: "2026-12-07",
    issueFrom: new Date("2026-12-07T00:00:00.000Z"),
    issueUntil: new Date("2026-12-14T00:00:00.000Z"),
    redeemUntil: new Date("2026-12-17T00:00:00.000Z"),
    destroyed: false,
    keys: Object.fromEntries(KEY_PURPOSES.map((purpose) => [purpose, key])) as TicketKeyRow["keys"],
    protocol: {
      anonymityFloor: 3,
      slotMinutes: SLOT_MINUTES,
      ticketsPerDevicePerWeek: 5,
      ticketSlotsPerAccount: 2,
      ticketKeyBits: 3072,
    },
    ...change,
  };
}

/** A server whose main holds `rows`, which the test changes as another process would, and whose clock it sets. */
function server(rows: TicketKeyRow[]) {
  const site = {
    now: slotStartsAt,
    rows,
    read: (epochId: string) => publicEpoch(context, epochId),
  };
  const context = {
    clock: { now: () => site.now },
    settings: () => ({ slotMinutes: SLOT_MINUTES }),
    storage: { getTicketKey: async (epochId: string) => site.rows.find((row) => row.epochId === epochId) },
    publicEpochs: new PublicEpochCache(),
  } as unknown as Parameters<typeof publicEpoch>[0];
  return site;
}

describe("an epoch's public part, kept between requests", () => {
  it("is the one read earlier until the slot ends, and main's again from the next slot's first instant", async () => {
    const site = server([epochRow()]);
    expect((await site.read("2026-12-07"))!.protocol.anonymityFloor).toBe(3);
    site.rows = [epochRow({ protocol: { ...epochRow().protocol, anonymityFloor: 7 } })];

    site.now = before(nextSlotStartsAt);
    expect((await site.read("2026-12-07"))!.protocol.anonymityFloor).toBe(3);
    site.now = nextSlotStartsAt;
    expect((await site.read("2026-12-07"))!.protocol.anonymityFloor).toBe(7);
  });

  it("is main's again from the instant redemption ends, when the keys are destroyed, even within a slot", async () => {
    const redeemUntil = new Date(slotStartsAt.getTime() + 5 * 60_000);
    const site = server([epochRow({ redeemUntil })]);
    expect((await site.read("2026-12-07"))!.destroyed).toBe(false);
    site.rows = [epochRow({ redeemUntil, destroyed: true })];

    site.now = before(redeemUntil);
    expect((await site.read("2026-12-07"))!.destroyed).toBe(false);
    site.now = redeemUntil;
    expect((await site.read("2026-12-07"))!.destroyed).toBe(true);
  });

  it("is found by the first read after a new epoch is made", async () => {
    const site = server([]);
    expect(await site.read("2026-12-07")).toBeUndefined();
    site.rows = [epochRow()];
    expect((await site.read("2026-12-07"))!.epochId).toBe("2026-12-07");
  });

  it("carries each purpose's public key and no private one", async () => {
    const epoch = (await server([epochRow()]).read("2026-12-07"))!;
    for (const purpose of KEY_PURPOSES) expect(epoch.publicKeys[purpose]).toEqual(new Uint8Array([1, 2, 3]));
    expect(JSON.stringify(epoch)).not.toContain("privateKeySealed");
  });
});
