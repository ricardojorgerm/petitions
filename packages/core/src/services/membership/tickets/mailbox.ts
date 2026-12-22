// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The mailbox an email request names: how an address is normalised and bucketed, the send quota its
 * bucket counts against, its domain's day budgets, the queued email itself, and when a ticket's email stops
 * being useful.
 */
import { canonicalBytes, utf8 } from "@petitions/crypto/primitives";
import { addDays, ceilToSlot, floorToSlot, minutesFrom, type Day } from "../../../dates.ts";
import { type CoreContext, today } from "../../../context.ts";
import type { EmailQueueRow, LimitValues, TicketKeyRow } from "../../../rows.ts";
import { domainExempt } from "../../site/limits.ts";

/**
 * A bare address only: a dot-atom local part and a host name of letters, digits and hyphens. Display
 * names (`x<a@b>`), groups (`g:a@b;`), lists, quoted parts, comments and a trailing dot are refused:
 * the mailer would deliver each of them to the same mailbox while the quota saw a different address.
 */
const EMAIL_PATTERN =
  /^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+(?:\.[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+)*@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Providers that ignore dots in the local part, and their canonical domain. */
const DOTLESS_DOMAINS: Readonly<Record<string, string>> = { "gmail.com": "gmail.com", "googlemail.com": "gmail.com" };

/**
 * The address the weekly email quota counts against: a deliberately coarse bucket, not a claim that two addresses are
 * one mailbox. "+tag" is dropped for every domain, since a provider list would leave every custom domain as a free
 * bypass; distinct mailboxes that share a bucket only share a quota. `undefined` for an invalid address.
 */
export function emailQuotaBucket(email: string): string | undefined {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf("@");
  // An all-digit top-level label is an IP address, which the URL parser would rewrite (`1.2` is `1.0.0.2`).
  if (normalized.length > 254 || at > 64 || !EMAIL_PATTERN.test(normalized) || /\.\d+$/.test(normalized))
    return undefined;
  let local = normalized.slice(0, at).split("+")[0]!;
  let domain: string;
  try {
    domain = new URL(`http://${normalized.slice(at + 1)}`).hostname; // international domains in their ASCII form
  } catch {
    return undefined;
  }
  const dotless = DOTLESS_DOMAINS[domain];
  if (dotless) {
    local = local.replaceAll(".", "");
    domain = dotless;
  }
  return `${local}@${domain}`;
}

/** The mailbox a request names: where its email goes, and the coarse bucket its quotas count against. */
export interface Mailbox {
  /** The address the email is delivered to. */
  delivery: string;
  /** `emailQuotaBucket` of it: a few distinct mailboxes may share one bucket, and so one quota. */
  bucket: string;
  /** The weekly send quota's key, shared by every email route. */
  rateKey: Uint8Array;
  /** The first day the weekly quotas count. */
  sinceDay: Day;
}

/** What a mailbox's quotas count by, without the address its email goes to (a bucket is never parsed again as one). */
export type MailboxQuota = Omit<Mailbox, "delivery">;

/** Undefined for an address with no bucket, which no route accepts. */
export async function mailboxOf(context: CoreContext, email: string): Promise<Mailbox | undefined> {
  const delivery = normalizeEmail(email);
  const bucket = emailQuotaBucket(delivery);
  return bucket === undefined ? undefined : { delivery, ...(await mailboxQuotaForBucket(context, bucket)) };
}

/** A quota bucket's send-quota key and window. */
export async function mailboxQuotaForBucket(context: CoreContext, bucket: string): Promise<MailboxQuota> {
  return {
    bucket,
    rateKey: await context.secretBox.mac("email-rate", utf8(bucket)),
    sinceDay: addDays(today(context), -(context.config.retention.emailRateTtlDays - 1)),
  };
}

/**
 * The key of a day's budget for a quota bucket's domain, or `undefined` when the domain is exempt. The key names
 * neither the domain nor the day, and `purpose` keeps each counter's key apart. The caller passes the day its operation
 * counts on, so every counter one request touches counts on the same day.
 */
export async function domainBudgetKey(
  context: CoreContext,
  limits: LimitValues,
  bucket: string,
  day: Day,
  purpose: "admission-domain" | "ticket-email-domain" | "withdrawal-email-domain",
): Promise<Uint8Array | undefined> {
  // A bucket is `local@domain` with no other "@" (`emailQuotaBucket`).
  const domain = bucket.slice(bucket.indexOf("@") + 1);
  if (domainExempt(limits, domain)) return undefined;
  return context.secretBox.mac(purpose, utf8(`${day}|${domain}`));
}

/**
 * The queue row for one email: generic content naming no petition, sealed under the server secret, sent at the first
 * slot boundary after the requester's random delay (longer when they asked for more privacy). It is deleted unsent once
 * its link could no longer be used (when the device drops what it waits with or, for a ticket of `epoch`, the epoch
 * stops redeeming), so a relay that was down that long sends nothing late.
 */
export async function queuedEmail(
  context: CoreContext,
  email: {
    to: string;
    link: string;
    kind: "signature" | "withdrawal";
    morePrivate: boolean;
    locale?: string | undefined;
    requestedAt: Date;
    epoch?: TicketKeyRow;
  },
): Promise<EmailQueueRow> {
  const windows = context.config.windows;
  const { slotMinutes } = context.settings();
  const delays = email.morePrivate ? windows.emailPrivateDelayMinutes : windows.emailDelayMinutes;
  const message = { to: email.to, ...context.renderConfirmationEmail(email.link, email.kind, email.locale) };
  const pendingEnds = minutesFrom(email.requestedAt, windows.pendingSignatureHours * 60);
  const redeemUntil = email.epoch?.redeemUntil ?? pendingEnds;
  return {
    id: context.random.uuid(),
    sendAfter: ceilToSlot(minutesFrom(email.requestedAt, context.random.integer(delays.min, delays.max)), slotMinutes),
    expiresAt: floorToSlot(pendingEnds < redeemUntil ? pendingEnds : redeemUntil, slotMinutes),
    sealedMessage: await context.secretBox.seal(canonicalBytes(message), "email-queue"),
  };
}

/**
 * The guest's mailbox key `k_m`, sent in every guest link. The browser seals its guest receipts with it, so
 * only someone who reads this mailbox can open them on that browser. It comes from the exact delivery
 * address, never the coarse quota bucket: two mailboxes that share a bucket never share a key.
 */
export const mailboxKey = (context: CoreContext, mailbox: Mailbox) =>
  context.secretBox.mac("guest-receipt", utf8(mailbox.delivery));

/**
 * What a guest confirmation link proves about its mailbox, sealed under the server secret: its quota bucket,
 * until when, and a random id. An account made right after the signature redeems it once, to join the group
 * without a second email (`upgradeAdmission`).
 */
export interface MailboxCapsule {
  id: string;
  bucket: string;
  /** Milliseconds since the epoch, on a tick of the public clock (`expiryAfter`): it says only in which slot the email was asked for. */
  until: number;
}
