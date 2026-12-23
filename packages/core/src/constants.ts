// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Framework-free constants that browser bundles may import without pulling in zod. */

/** The states of a report in the administrator's queue. */
export const REPORT_STATUSES = ["open", "review", "closed"] as const;

/** The id of a region pack, which is also its folder's name. */
export const REGION_ID = /^[a-z_]{2,20}$/;

/**
 * Browsers cache the group's members up to a checkpoint every this many batches and then ask only for
 * what changed. A coarse checkpoint, shared by every device that fetched since it, says nothing about
 * when one device last signed.
 */
export const GROUP_CHECKPOINT_BATCHES = 96;

/** The site's members: the family every petition names, and the id of its first generation. */
export const MEMBERS_GROUP = "members";

/** The root a group has before its first member: where its logged chain of roots starts. */
export const EMPTY_GROUP_ROOT = "0";

/** Numbered group changes per fixed page of the operations endpoint. */
export const GROUP_OPERATIONS_PAGE = 200;

/** The most entries a fixed page of a public log holds, whatever `submission.logPageSize` is set to. */
export const MAX_LOG_PAGE_SIZE = 10_000;

/**
 * A group renewal: how long the older generation stays open beside the new one, by default
 * and at most, in days; the administrator may also close it once the new one reaches a size.
 */
export const RENEWAL_OVERLAP_DAYS = { default: 365, min: 30, max: 730 } as const;

/**
 * Days a receipt stays after its publication day so an exact client retry still answers success.
 * Browsers drop unknown retry state after at most 72 hours.
 */
export const INTAKE_RECEIPT_RETRY_DAYS = 7;

/**
 * What one line of text cannot hold, as a regular expression's character class: control characters, line and
 * paragraph separators, and half of a surrogate pair.
 */
export const LINE_BREAKERS = "\\p{Cc}\\p{Cs}\\p{Zl}\\p{Zp}";

/** The most petitions one bulk moderation decision, and its one passkey prompt, may cover. */
export const MODERATION_BATCH_MAX = 50;
/** The longest private note a moderation decision may carry. */
export const MODERATION_NOTE_MAX = 2_000;

/** A request id the device chose for what it keeps waiting for the email. */
export const PENDING_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** How to reach a person: a web address or an email address. */
export const isContact = (value: string) =>
  /^https?:\/\/[^\s]+$/.test(value) || /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/.test(value);

/** The smallest anonymity floor a site can set. */
export const SMALLEST_ANONYMITY_FLOOR = 2;
/** Whether a value read from the log or the site is an anonymity floor a site can set. */
export const isAnonymityFloor = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= SMALLEST_ANONYMITY_FLOOR;

/** Milliseconds in a minute, an hour and a day. */
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** The most hours a device waits for an email it asked for: the settings check refuses a longer `windows.pendingSignatureHours`. */
export const MAX_PENDING_HOURS = 72;
/** How long a request waits for its email, in milliseconds. */
export const pendingLifetime = (hours: number) => hours * HOUR;
