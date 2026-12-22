// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Day-granularity dates. Persisted rows carry days ("YYYY-MM-DD"), never times, so timestamps cannot be used to
 * correlate requests. The site's day is the calendar date in the administrator's time zone (`dayIn`); slots count UTC
 * milliseconds.
 */

export type Day = string;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MILLISECONDS_PER_DAY = 86_400_000;
const MILLISECONDS_PER_MINUTE = 60_000;

export function dayStart(day: Day): Date {
  return new Date(`${day}T00:00:00Z`);
}

/** Whether `value` is a real calendar date written `YYYY-MM-DD`. */
export function isDay(value: unknown): value is Day {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const date = dayStart(value);
  return !Number.isNaN(date.getTime()) && toDayString(date) === value;
}

/** The UTC calendar date of `date`; the site's own day is `dayIn`. */
export function toDayString(date: Date): Day {
  return date.toISOString().slice(0, 10);
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** The local calendar date in `timeZone`. When midnight repeats, the day starts at the first midnight. */
export function dayIn(date: Date, timeZone: string): Day {
  if (timeZone === "UTC") return toDayString(date);
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts["year"]!.padStart(4, "0")}-${parts["month"]}-${parts["day"]}`;
}

/** Whether this runtime knows `value` as a time zone. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function addDays(day: Day, days: number): Day {
  return toDayString(new Date(dayStart(day).getTime() + days * MILLISECONDS_PER_DAY));
}

/** The whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: Day, to: Day): number {
  return Math.round((dayStart(to).getTime() - dayStart(from).getTime()) / MILLISECONDS_PER_DAY);
}

export function compareDays(left: Day, right: Day): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function minutesFrom(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * MILLISECONDS_PER_MINUTE);
}

/** Whole minutes since the Unix epoch at `date`: what a query compares with a slot's end, `(slotNo + 1) × slotMinutes`. */
export function epochMinutes(date: Date): number {
  return Math.floor(date.getTime() / MILLISECONDS_PER_MINUTE);
}

/** The longest public-clock slot a site can set, in minutes. */
export const MAX_SLOT_MINUTES = 60;

export const MINUTES_PER_DAY = 24 * 60;

/** Whether a slot of this many minutes divides the day, so every day starts on a slot boundary. */
export const slotDividesDay = (slotMinutes: number) => MINUTES_PER_DAY % slotMinutes === 0;

/** The public clock's slot, in minutes, of a site that sets none. */
export const DEFAULT_SLOT_MINUTES = 15;

/** A slot length a site states, as it counts: the default when it states none, and never above the longest. */
export const effectiveSlotMinutes = (stated: unknown): number =>
  typeof stated === "number" && stated > 0 ? Math.min(stated, MAX_SLOT_MINUTES) : DEFAULT_SLOT_MINUTES;

/** The number of the slot containing `date`: slot `n` starts `n × slotMinutes` minutes after the Unix epoch. */
export function slotNumber(date: Date, slotMinutes: number): number {
  return Math.floor(epochMinutes(date) / slotMinutes);
}

export function slotStart(slotNo: number, slotMinutes: number): Date {
  return new Date(slotNo * slotMinutes * MILLISECONDS_PER_MINUTE);
}

/** A slot of the public clock, of the length in force when it was used. */
export interface Slot {
  slotNo: number;
  slotMinutes: number;
}

/** When a slot closes: from then on what it holds is public. */
export function slotEnd(slot: Slot): Date {
  return slotStart(slot.slotNo + 1, slot.slotMinutes);
}

/** The order of slots in every log: by when they close, then by when they open, as a new length can share either. */
export function compareSlots(left: Slot, right: Slot): number {
  const opens = (slot: Slot) => slotStart(slot.slotNo, slot.slotMinutes).getTime();
  return slotEnd(left).getTime() - slotEnd(right).getTime() || opens(left) - opens(right);
}

export function floorToSlot(date: Date, slotMinutes: number): Date {
  return slotStart(slotNumber(date, slotMinutes), slotMinutes);
}

/** The first slot boundary at or after `date`: an expiry rounded up to it reveals only its creation slot. */
export function ceilToSlot(date: Date, slotMinutes: number): Date {
  const start = floorToSlot(date, slotMinutes);
  return start.getTime() === date.getTime() ? start : minutesFrom(start, slotMinutes);
}

/**
 * The ticket epoch containing `at`, or the one `offset` epochs after it: fixed issuance windows counted from the
 * Unix epoch and named by their first day, redeemable until the grace after issuance ends.
 */
export function epochBounds(
  windows: { ticketEpochIssuanceDays: number; ticketRedemptionGraceHours: number },
  at: Date,
  offset = 0,
) {
  const length = windows.ticketEpochIssuanceDays * MILLISECONDS_PER_DAY;
  const issueFrom = new Date((Math.floor(at.getTime() / length) + offset) * length);
  const issueUntil = new Date(issueFrom.getTime() + length);
  const redeemUntil = minutesFrom(issueUntil, windows.ticketRedemptionGraceHours * 60);
  return { epochId: toDayString(issueFrom), issueFrom, issueUntil, redeemUntil };
}
