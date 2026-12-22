// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The site settings that change while the server runs: the current epoch's protocol parameters, the time zone of the
 * site's day and the per-address request rate. They are read from an immutable snapshot (`context.settings()`) that a
 * new epoch or an administrator's change replaces as a whole, so a reader holding one keeps a consistent set of values.
 */
import type { SiteConfig } from "./config.ts";
import type { ProtocolParameters } from "./rows.ts";

export interface RuntimeSettings extends Readonly<ProtocolParameters> {
  /** The time zone whose midnight starts the site's day; only the calendar day follows it. */
  readonly timeZone: string;
  /** The administrator's per-address request rate, from which the server scales each endpoint's rule. */
  readonly requestsPerIpPerMinute: number;
}

/** A frozen snapshot of `values`: the only way a snapshot is made, so none can be changed once read. */
export function runtimeSettings(values: RuntimeSettings): RuntimeSettings {
  return Object.freeze({
    anonymityFloor: values.anonymityFloor,
    slotMinutes: values.slotMinutes,
    ticketsPerDevicePerWeek: values.ticketsPerDevicePerWeek,
    ticketSlotsPerAccount: values.ticketSlotsPerAccount,
    timeZone: values.timeZone,
    requestsPerIpPerMinute: values.requestsPerIpPerMinute,
  });
}

/** The settings before any epoch or administrator's change applies: the config file's, in UTC. */
export function bootSettings(config: SiteConfig): RuntimeSettings {
  return runtimeSettings({
    anonymityFloor: config.anonymityFloor,
    slotMinutes: config.windows.slotMinutes,
    ticketsPerDevicePerWeek: config.rateLimits.ticketsPerDevicePerWeek,
    ticketSlotsPerAccount: config.rateLimits.ticketSlotsPerAccount,
    timeZone: "UTC",
    requestsPerIpPerMinute: config.rateLimits.requestsPerIpPerMinute,
  });
}

/**
 * `current` with `change` applied, as a new snapshot; `current` itself when nothing changes, so a reader
 * that compares snapshots sees a change only when there is one.
 */
export function withSettings(current: RuntimeSettings, change: Partial<RuntimeSettings>): RuntimeSettings {
  const next = runtimeSettings({ ...current, ...change });
  return (Object.keys(next) as (keyof RuntimeSettings)[]).every((key) => next[key] === current[key]) ? current : next;
}

/** The protocol parameters of a snapshot: the current epoch's, once it applies. */
export function protocolOf(settings: RuntimeSettings): ProtocolParameters {
  return {
    anonymityFloor: settings.anonymityFloor,
    slotMinutes: settings.slotMinutes,
    ticketsPerDevicePerWeek: settings.ticketsPerDevicePerWeek,
    ticketSlotsPerAccount: settings.ticketSlotsPerAccount,
  };
}

/** Where a context keeps its snapshot: `settings` reads the one in force, `adoptSettings` replaces it. */
export interface SettingsCell {
  settings(): RuntimeSettings;
  adoptSettings(next: RuntimeSettings): void;
}

export function createSettingsCell(initial: RuntimeSettings): SettingsCell {
  let current = runtimeSettings(initial);
  return {
    settings: () => current,
    adoptSettings(next) {
      current = Object.isFrozen(next) ? next : runtimeSettings(next);
    },
  };
}
