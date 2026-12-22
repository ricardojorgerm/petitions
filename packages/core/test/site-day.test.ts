// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { siteDay, today, type CoreContext } from "../src/context.ts";
import { dayIn, isTimeZone, toDayString } from "../src/dates.ts";
import { logSlotAt } from "../src/services/site/logs.ts";

const context = (now: string, timeZone = "UTC") =>
  ({
    clock: { now: () => new Date(now) },
    settings: () => ({ slotMinutes: 15, timeZone }),
  }) as unknown as Pick<CoreContext, "clock" | "settings">;

describe("the site's day", () => {
  it("is the calendar date in the time zone, changing at its midnight", () => {
    // Tokyo is 9 hours ahead of UTC; Los Angeles 7 hours behind in summer, 8 in winter.
    expect(dayIn(new Date("2026-07-01T14:59:59Z"), "Asia/Tokyo")).toBe("2026-07-01");
    expect(dayIn(new Date("2026-07-01T15:00:00Z"), "Asia/Tokyo")).toBe("2026-07-02");
    expect(dayIn(new Date("2026-07-02T06:59:59Z"), "America/Los_Angeles")).toBe("2026-07-01");
    expect(dayIn(new Date("2026-07-02T07:00:00Z"), "America/Los_Angeles")).toBe("2026-07-02");
    expect(dayIn(new Date("2026-12-02T07:59:59Z"), "America/Los_Angeles")).toBe("2026-12-01");
    expect(dayIn(new Date("2026-07-01T23:30:00Z"), "Europe/Lisbon")).toBe("2026-07-02");
    expect(dayIn(new Date("2026-12-01T23:30:00Z"), "Europe/Lisbon")).toBe("2026-12-01");
    expect(dayIn(new Date("2026-07-01T23:59:59Z"), "UTC")).toBe("2026-07-01");
  });

  it("never goes back as time moves on, even where clocks change around midnight", () => {
    const zones = [
      "Europe/Lisbon",
      "Atlantic/Azores",
      "America/Havana",
      "America/Sao_Paulo",
      "Asia/Tehran",
      "Australia/Lord_Howe",
      "Pacific/Apia",
    ];
    // These windows cover daylight saving transitions near local midnight, including São Paulo and Tehran.
    const transitions = [
      Date.UTC(2018, 10, 3),
      Date.UTC(2019, 1, 16),
      Date.UTC(2022, 2, 21),
      Date.UTC(2022, 8, 21),
      Date.UTC(2026, 2, 28),
      Date.UTC(2026, 9, 24),
    ];
    for (const zone of zones) {
      for (const start of transitions) {
        let previous = "";
        for (let step = 0; step < 48 * 4; step++) {
          const day = dayIn(new Date(start + step * 15 * 60_000), zone);
          expect(day >= previous).toBe(true);
          previous = day;
        }
      }
    }
    fc.assert(
      fc.property(
        fc.constantFrom(...zones),
        fc.integer({ min: Date.UTC(2017, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.integer({ min: 0, max: 365 * 86_400_000 }),
        (zone, a, delta) => dayIn(new Date(a + delta), zone) >= dayIn(new Date(a), zone),
      ),
    );
  });

  it("is the day in the settings' zone, UTC's by default", () => {
    expect(today(context("2026-07-01T23:30:00Z"))).toBe("2026-07-01");
    expect(today(context("2026-07-01T23:30:00Z", "Europe/Lisbon"))).toBe("2026-07-02");
    expect(siteDay(context("2026-01-01T00:00:00Z", "America/Los_Angeles"), new Date("2026-07-01T23:30:00Z"))).toBe(
      "2026-07-01",
    );
  });

  it("is the site day of the instant a slot is asked for, and the slot stays a UTC count", () => {
    const base = context("2026-07-01T00:00:00Z", "Asia/Tokyo");
    const moment = new Date("2026-07-01T15:05:00Z");
    const slot = logSlotAt(base, moment);
    expect(slot.day).toBe("2026-07-02");
    expect(slot.slotNo).toBe(Math.floor(moment.getTime() / (15 * 60_000)));
    expect(toDayString(new Date(slot.slotNo * 15 * 60_000))).toBe("2026-07-01");
  });

  it("takes only zones the runtime knows", () => {
    for (const zone of ["UTC", "Europe/Lisbon", "Atlantic/Azores", "America/Los_Angeles"])
      expect(isTimeZone(zone)).toBe(true);
    for (const zone of ["", "Europe/Atlantis", "Lisbon", "not a zone", "x".repeat(65), 5, null])
      expect(isTimeZone(zone)).toBe(false);
  });
});
