// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Everything a service needs, injected once at boot. Services are plain
 * async functions taking this context; they hold no state of their own.
 */
import type { SiteConfig } from "./config.ts";
import type { AnonymousIntake } from "./intake.ts";
import { dayIn, floorToSlot, minutesFrom, type Day } from "./dates.ts";
import type { LifecyclePolicy } from "./lifecycle.ts";
import type { AssertionVerifier, Clock, FieldRegistry, Random, SecretBox, SharedFiles, Storage } from "./ports.ts";
import type { PublicEpochCache } from "./public-epochs.ts";
import type { SettingsCell } from "./settings.ts";

export interface RegionPackInfo {
  id: string;
  version: string;
  /** Undertaking text by version, in the region's default locale. */
  undertakingText(version: string): string | undefined;
  /** The region pack's `defaultExemptDomains` (`RegionPack`). */
  defaultExemptDomains: readonly string[];
  /** The default of the administrator's time zone setting. */
  timeZone: string;
}

export interface ConfirmationEmailRenderer {
  /** `withdrawal`: the link confirms a withdrawal kept on the device; neither kind names a petition. */
  (link: string, kind: "signature" | "withdrawal", locale?: string): { subject: string; text: string; html?: string };
}

export interface CoreContext extends SettingsCell {
  /** Split scratch intake in production, the direct intake (`directIntake`) on a single database. */
  intake: AnonymousIntake;
  publishClock?: () => Promise<{ roots: number; transitions: number }>;
  /** What the server booted with; the values that change while it runs come from `settings()`. */
  config: SiteConfig;
  storage: Storage;
  /** This process's memory of the epochs main holds (`publicEpoch`). */
  publicEpochs: PublicEpochCache;
  clock: Clock;
  random: Random;
  registry: FieldRegistry;
  secretBox: SecretBox;
  assertions: AssertionVerifier;
  regionPack: RegionPackInfo;
  renderConfirmationEmail: ConfirmationEmailRenderer;
  /** The list store (`LIST_STORAGE_URL`); without one, lists are not shared as links. */
  sharedFiles?: SharedFiles;
}

/** The site's day now. */
export function today(context: Pick<CoreContext, "clock" | "settings">): Day {
  return siteDay(context, context.clock.now());
}

/** The site's day at `date`: its calendar date in the administrator's time zone. */
export function siteDay(context: Pick<CoreContext, "settings">, date: Date): Day {
  return dayIn(date, context.settings().timeZone);
}

export function lifecyclePolicy(config: SiteConfig): LifecyclePolicy {
  return {
    maxExtensionDays: config.maxExtensionDays,
    maxOpenDays: config.maxOpenDays,
    autoArchiveAfterCloseDays: config.retention.autoArchiveAfterCloseDays,
    purgeAfterArchiveDays: config.retention.purgeAfterArchiveDays,
  };
}

/**
 * An expiry at least `minutes` from now, on a tick of the public clock, counted from the start
 * of the current slot: every row made in one slot gets the same expiry, so the stored value says only in
 * which slot the row was made. The lifetime is `[m, m + slot)`, with `m` = `minutes` rounded up to slots.
 */
export function expiryAfter(context: Pick<CoreContext, "clock" | "settings">, minutes: number): Date {
  const slotMinutes = context.settings().slotMinutes;
  const slots = Math.ceil(minutes / slotMinutes) + 1;
  return minutesFrom(floorToSlot(context.clock.now(), slotMinutes), slots * slotMinutes);
}
