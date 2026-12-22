// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The budgets: everything the site counts so as to refuse more of it, a unit at a time, by budget, key and day
 * (`BudgetStore`, the `budgets` table). A key is a keyed hash that names nothing by itself: a mailbox, a
 * domain, a proof's tag. A budget the whole site shares has the empty key (`SITE_WIDE`).
 */
export const BUDGETS = [
  /** Emails by mailbox and by domain. Each quota's key is a MAC with a purpose of its own (mailbox.ts). */
  "email",
  /** Signing emails, members' and guests', site-wide (`rateLimits.signingEmailsPerDay`). */
  "signing-email",
  /** Withdrawal emails, site-wide (`rateLimits.withdrawalEmailsPerDay`): never spent by signing. */
  "withdrawal-email",
  /** Guest signing emails, site-wide (`guestTicketsPerDay`). */
  "guest-email",
  /** Group places, site-wide (`admissionsPerDay`). */
  "admission",
  /** Group places by email domain (`admissionsPerDomainPerDay`). */
  "admission-domain",
  /** A report slot's tag, used once a day. */
  "report-slot",
  /** A withdrawal notice's place, used once a day. */
  "withdrawal-place",
] as const;

export type Budget = (typeof BUDGETS)[number];

/** The key of a budget the whole site shares. */
export const SITE_WIDE = new Uint8Array(0);
