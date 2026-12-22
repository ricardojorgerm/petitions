// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import {
  applyEpochProtocol,
  bootSettings,
  changeLimits,
  configNotInForce,
  createSettingsCell,
  defaultLimits,
  LIMIT_BOUNDS,
  parseSiteConfig,
  limitsIssue,
  withSettings,
  type LimitValues,
  type SettingsCell,
} from "../src/index.ts";

const config = parseSiteConfig({
  site: {
    name: "Teste",
    origin: "https://peticoes.test",
    rpId: "peticoes.test",
    region: "pt",
    locales: ["pt-PT"],
    defaultLocale: "pt-PT",
  },
  undertakingVersion: "pt-1",
  windows: {},
  rateLimits: {},
  retention: {},
  submission: {},
});
const context = {
  config,
  settings: () => bootSettings(config),
  regionPack: { defaultExemptDomains: ["gmail.com", "sapo.pt"], timeZone: "Europe/Lisbon" },
} as never;

describe("the limits the administrator controls", () => {
  it("start from the config and the region's exempt list, within their bounds", () => {
    const defaults = defaultLimits(context);
    expect(defaults).toMatchObject({
      accountsPerDay: null,
      publicationsPerDay: null,
      admissionsPerDay: 5_000,
      admissionsPerDomainPerDay: 50,
      exemptDomains: ["gmail.com", "sapo.pt"],
      timeZone: "Europe/Lisbon",
    });
    expect(limitsIssue(context, defaults)).toBeUndefined();
  });

  it("refuse a change by the name of the rule it breaks", () => {
    const defaults = defaultLimits(context);
    const issue = (change: Partial<LimitValues>) => limitsIssue(context, { ...defaults, ...change });
    const protocol = (change: object) => issue({ nextProtocol: { ...defaults.nextProtocol, ...change } });
    for (const outside of [
      { accountsPerDay: 0 },
      { admissionsPerDay: null as never },
      { requestsPerIpPerMinute: LIMIT_BOUNDS.requestsPerIpPerMinute.max + 1 },
      { admissionsPerDomainPerDay: 1.5 },
      { exemptDomains: ["gmail.com", "gmail.com"] },
    ])
      expect(issue(outside)).toEqual({ rule: "invalid" });
    for (const outside of [{ anonymityFloor: 1 }, { slotMinutes: 61 }, { ticketsPerDevicePerWeek: 21 }])
      expect(protocol(outside)).toEqual({ rule: "invalid" });
    expect(protocol({ slotMinutes: 7 })).toEqual({ rule: "slot" });
    for (const domain of ["Gmail.com", "not a domain", "açores.pt"])
      expect(issue({ exemptDomains: [domain] })).toEqual({ rule: "domain", domain });
    // A limit that sits inside another cannot be set above it: the lower one would be the real limit.
    expect(issue({ guestTicketsPerDay: 50_001 })).toEqual({
      rule: "above",
      limit: "guestTicketsPerDay",
      ceiling: "rateLimits.signingEmailsPerDay",
      max: 50_000,
    });
    expect(issue({ guestTicketsPerAddressPerWeek: 11 })).toEqual({
      rule: "above",
      limit: "guestTicketsPerAddressPerWeek",
      ceiling: "emailsPerAddressPerWeek",
      max: 10,
    });
    expect(issue({ exemptDomains: [] })).toBeUndefined();
    // International domains are listed as the bucket has them, in ASCII, top-level domain included.
    expect(issue({ exemptDomains: ["xn--exemplo-o-s2a7b.pt", "correio.xn--p1ai"] })).toBeUndefined();
    expect(issue({ accountsPerDay: 10, publicationsPerDay: null })).toBeUndefined();
  });

  it("refuse a slot that leaves the slowest email no moment to be sent before its link ends", () => {
    // The longest email delay is a day, and the device waits 25 hours: two slots of 30 minutes fit after it.
    const windows = { ...config.windows, pendingSignatureHours: 25 };
    const short = { config: { ...config, windows } } as never;
    const defaults = defaultLimits(context);
    const slot = (slotMinutes: number) =>
      limitsIssue(short, { ...defaults, nextProtocol: { ...defaults.nextProtocol, slotMinutes } });
    expect(slot(30)).toBeUndefined();
    expect(slot(60)).toEqual({
      rule: "above",
      limit: "slotMinutes",
      ceiling: "(windows.pendingSignatureHours × 60 − windows.emailPrivateDelayMinutes.max) ÷ 2",
      max: 30,
    });
  });

  it("take a time zone only if the runtime knows it, and a change with any other is refused unsaved", async () => {
    const defaults = defaultLimits(context);
    for (const timeZone of ["Atlantic/Azores", "America/Los_Angeles", "UTC"])
      expect(limitsIssue(context, { ...defaults, timeZone })).toBeUndefined();
    for (const timeZone of ["", "Europe/Atlantis", "Lisbon", 0 as never])
      expect(limitsIssue(context, { ...defaults, timeZone })).toEqual({ rule: "invalid" });
    // Refused before the storage is touched: this context has none.
    expect(
      await changeLimits(context, {
        values: { ...defaults, timeZone: "Europe/Atlantis" },
        expectedRevision: 0,
        credentialId: "admin",
        evidence: "{}",
        claim: async () => true,
      }),
    ).toEqual({ ok: false, error: "request-invalid" });
  });
});

describe("a config file edited after its values were taken up", () => {
  it("gets one warning per value that is not the one in force, saying where to change it", async () => {
    const running = (stored: Partial<LimitValues>, floor: number) =>
      ({
        ...(context as object),
        settings: () => withSettings(bootSettings(config), { anonymityFloor: floor }),
        storage: { getSiteLimits: async () => ({ values: stored, revision: 1 }) },
      }) as never;
    // Nothing saved on the limits page and the first key made from the file: nothing to say.
    expect(await configNotInForce(running({}, 10))).toEqual([]);
    // The administrator's own time zone and caps are no setting of the file.
    expect(
      await configNotInForce(running({ timeZone: "UTC", accountsPerDay: 5, admissionsPerDay: 5_000 }, 10)),
    ).toEqual([]);
    expect(await configNotInForce(running({ admissionsPerDay: 4_000 }, 7))).toEqual([
      "config: rateLimits.admissionsPerDay is 5000 in the file but 4000 is in force; change it in Administration → Limits",
      "config: anonymityFloor is 10 in the file but 7 is in force; change it in Administration → Limits",
    ]);
  });
});

describe("a new epoch's parameters", () => {
  const protocol = { anonymityFloor: 7, slotMinutes: 10, ticketsPerDevicePerWeek: 4, ticketSlotsPerAccount: 2 };
  const epoch = (cell: SettingsCell) =>
    ({
      config,
      ...cell,
      clock: { now: () => new Date("2026-11-24T12:00:00Z") },
      storage: { getTicketKey: async () => ({ protocol }) },
    }) as never;

  it("come in as a new snapshot: the settings and the config a reader already holds stay as they were", async () => {
    const cell = createSettingsCell(withSettings(bootSettings(config), { timeZone: "Europe/Lisbon" }));
    const held = cell.settings();
    const heldValues = { ...held };
    const configValues = structuredClone(config);
    await applyEpochProtocol(epoch(cell));
    expect(cell.settings()).not.toBe(held);
    expect(cell.settings()).toEqual({ ...heldValues, ...protocol });
    expect(held).toEqual(heldValues);
    expect(config).toEqual(configValues);
    expect(config.anonymityFloor).toBe(10);
    expect(config.windows.slotMinutes).toBe(15);
    // The same epoch again is no change: the snapshot in force stays the same object.
    const adopted = cell.settings();
    await applyEpochProtocol(epoch(cell));
    expect(cell.settings()).toBe(adopted);
  });

  it("cannot be written into a snapshot or the config in place", () => {
    const settings = bootSettings(config);
    expect(() => Object.assign(settings, { anonymityFloor: 7 })).toThrow(TypeError);
    expect(() => Object.assign(config, { anonymityFloor: 7 })).toThrow(TypeError);
    expect(() => Object.assign(config.windows, { slotMinutes: 10 })).toThrow(TypeError);
    expect(() => Object.assign(config.rateLimits, { ticketSlotsPerAccount: 1 })).toThrow(TypeError);
    expect(settings.anonymityFloor).toBe(10);
  });
});
