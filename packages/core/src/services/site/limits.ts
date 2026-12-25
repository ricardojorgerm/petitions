// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Every operational limit is an administrator control. The config file (and the region pack) holds the defaults and
 * `config.ts` the hard bounds. This module is what the limits are, which every theme reads, and how a ticket epoch's
 * protocol parameters come into the settings in force; how the administrator changes them is `limit-changes.ts`.
 */
import { type Budget, SITE_WIDE } from "../../budgets.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";

import { guestTicketLimits } from "../../config.ts";
import { type Day, epochBounds, isTimeZone } from "../../dates.ts";
import type { CoreContext } from "../../context.ts";
import type { LimitValues, ProtocolParameters, SiteLimits } from "../../rows.ts";
import { bootSettings, createSettingsCell, protocolOf, withSettings, type SettingsCell } from "../../settings.ts";

export type { LimitValues };

/**
 * The limits before any change by the administrator: the config file, then the region pack's exempt list
 * and time zone.
 */
export function defaultLimits(context: Pick<CoreContext, "config" | "regionPack" | "settings">): LimitValues {
  const limits = context.config.rateLimits;
  return {
    accountsPerDay: null,
    publicationsPerDay: null,
    admissionsPerDay: limits.admissionsPerDay,
    admissionsPerDomainPerDay:
      limits.admissionsPerDomainPerDay ?? Math.max(1, Math.floor(limits.admissionsPerDay / 100)),
    exemptDomains: [...(limits.exemptDomains ?? context.regionPack.defaultExemptDomains)],
    emailAdmissionsPerAddressPerWeek: limits.emailAdmissionsPerAddressPerWeek,
    emailsPerAddressPerWeek: limits.emailsPerAddressPerWeek,
    guestSignatures: limits.guestSignatures,
    ...guestTicketLimits(limits),
    requestsPerIpPerMinute: limits.requestsPerIpPerMinute,
    maxOutstandingChallenges: limits.maxOutstandingChallenges,
    timeZone: context.regionPack.timeZone,
    // Carried forward: the next epoch keeps the current parameters unless the administrator changes them.
    nextProtocol: protocolOf(context.settings()),
  };
}

/**
 * A warning for each value of the config file that is not the one in force. The file only starts them: the
 * floor, the slot and the allowances follow the week's key, and the limits follow the administrator's page
 * from its first save, so an edit of the file changes nothing by itself.
 */
export async function configNotInForce(
  context: Pick<CoreContext, "storage" | "config" | "regionPack" | "settings">,
): Promise<string[]> {
  const file = { ...defaultLimits(context), ...protocolOf(bootSettings(context.config)) };
  const inForce: Record<string, unknown> = {
    ...(await context.storage.getSiteLimits()).values,
    ...protocolOf(context.settings()),
  };
  const named: Record<string, string> = { anonymityFloor: "anonymityFloor", slotMinutes: "windows.slotMinutes" };
  return Object.entries(file)
    .filter(
      ([key, value]) => key in inForce && typeof value !== "object" && key !== "timeZone" && value !== inForce[key],
    )
    .map(
      ([key, value]) =>
        `config: ${named[key] ?? `rateLimits.${key}`} is ${String(value)} in the file but ${String(inForce[key])} ` +
        `is in force; change it in Administration → Limits`,
    );
}

type LimitsContext = Pick<CoreContext, "storage" | "config" | "regionPack" | "settings">;
type LimitsInForce = { values: LimitValues; revision: number };

function inForce(context: LimitsContext, stored: SiteLimits): LimitsInForce {
  return { values: { ...defaultLimits(context), ...stored.values }, revision: stored.revision };
}

/** The limits in force: the administrator's values over the defaults. */
export async function currentLimits(
  context: LimitsContext,
  store: Pick<StorageOperations, "getSiteLimits"> = context.storage,
): Promise<LimitsInForce> {
  return inForce(context, await store.getSiteLimits());
}

/** The limits in force, held for the rest of `transaction` so that a change waits for it. */
export async function lockedLimits(
  context: LimitsContext,
  transaction: Pick<StorageOperations, "lockSiteLimits">,
): Promise<LimitsInForce> {
  return inForce(context, await transaction.lockSiteLimits());
}

/**
 * The site's time zone: the administrator's, or the region's default while the stored zone is one this runtime
 * does not know, which would otherwise fail every request that asks for the day.
 */
export function siteTimeZone(values: Pick<LimitValues, "timeZone">, regionTimeZone: string): string {
  return isTimeZone(values.timeZone) ? values.timeZone : regionTimeZone;
}

/** Whether a cap is reached today: `count` is today's accounts or publications so far. */
export function capReached(cap: number | null, count: number): boolean {
  return cap !== null && count >= cap;
}

export type SiteBudget = readonly [budget: Budget, cap: number];

export async function spendSiteBudgets(
  transaction: Pick<StorageOperations, "spendBudget">,
  day: Day,
  budgets: readonly SiteBudget[],
): Promise<Result<void, "busy">> {
  const spent = await Promise.all(budgets.map(([budget, cap]) => transaction.spendBudget(budget, SITE_WIDE, day, cap)));
  return spent.every(Boolean) ? ok(undefined) : err("busy");
}

/** Whether an email domain is limited per mailbox only. */
export function domainExempt(values: LimitValues, domain: string): boolean {
  return values.exemptDomains.includes(domain);
}

/**
 * Adopts the current epoch's protocol parameters (the floor, the slot length and the ticket allowance) in a new
 * settings snapshot; one a reader already holds stays as it was. Until the current epoch is made, the settings in force
 * stay.
 */
export async function applyEpochProtocol(
  context: Pick<CoreContext, "storage" | "clock" | "config" | "settings" | "adoptSettings">,
): Promise<void> {
  const { epochId } = epochBounds(context.config.windows, context.clock.now());
  const protocol = (await context.storage.getTicketKey(epochId))?.protocol;
  if (protocol) adoptEpochProtocol(context, protocol);
}

/**
 * Settings a transaction can change without touching the ones in force: it applies the epoch to its own
 * copy, and the context takes the result (`adoptEpochProtocol`) only once the transaction has committed. A
 * rolled-back publication then leaves the settings every request reads unchanged.
 */
export function stagedSettings(context: Pick<CoreContext, "settings">): SettingsCell {
  return createSettingsCell(context.settings());
}

/**
 * Puts the protocol parameters of `protocol` (an epoch's, or the settings a committed transaction staged)
 * into the settings in force, as a new snapshot. The rest (the time zone, the request rate) stays the
 * context's own, which an administrator's change may have replaced meanwhile.
 */
export function adoptEpochProtocol(
  context: Pick<CoreContext, "settings" | "adoptSettings">,
  protocol: ProtocolParameters,
): void {
  const current = context.settings();
  const next = withSettings(current, protocolOf({ ...current, ...protocol }));
  if (next !== current) context.adoptSettings(next);
}
