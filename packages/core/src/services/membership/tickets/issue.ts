// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The four email routes: signing and withdrawing, for members and for guests. Each answers an exact retry
 * as it was answered, and its delayed, generic email carries the blind signature.
 */
import { canonicalBytes, toBase64Url, utf8 } from "@petitions/crypto/primitives";
import { type Budget, SITE_WIDE } from "../../../budgets.ts";
import type { SiteConfig } from "../../../config.ts";
import { PENDING_ID } from "../../../constants.ts";
import type { Day } from "../../../dates.ts";
import { type CoreContext, expiryAfter, today } from "../../../context.ts";
import { err, ok, type Result } from "../../../result.ts";
import type { StorageOperations } from "../../../ports.ts";
import type { EmailQueueRow, LimitValues, TicketKeyRow } from "../../../rows.ts";
import { currentEpoch, requestedEpoch, signBlinded } from "../epoch-keys.ts";
import { currentLimits, type SiteBudget, spendSiteBudgets } from "../../site/limits.ts";
import {
  type AdmissionGate,
  admissionPlace,
  admissionPrecheck,
  refuseUnlessAccepted,
  reserveAdmission,
} from "./admission.ts";
import { domainBudgetKey, type Mailbox, type MailboxCapsule, mailboxKey, mailboxOf, queuedEmail } from "./mailbox.ts";

export type IssuanceError =
  | "blinded-invalid"
  | "no-epoch"
  | "epoch-changed"
  | "email-invalid"
  /** The day's group places are taken: the same answer for every mailbox and petition. */
  | "busy";

export interface EmailRouteRequest {
  epochId: string;
  blinded: Uint8Array;
  email: string;
  morePrivate: boolean;
  locale?: string | undefined;
  /** Random client-chosen id of the device-local pending signature. */
  pendingId: string;
  /** The blinded admission token, when this device's identity is not in the group. */
  admissionBlinded?: Uint8Array | undefined;
}

/** The retry-cache entry for an accepted email request: its hash and epoch, never a signature. */
const cacheEntry = (context: CoreContext, epochId: string, requestHash: Uint8Array) => ({
  epochId,
  requestFingerprint: requestHash,
  expiresAt: expiryAfter(context, context.config.windows.issuanceCacheMinutes),
});

/**
 * A link to one of the pages that finish an email request. Its parts travel in the fragment, joined by dots:
 * the browser reads them, and they never reach the site again in a request line.
 */
const linkTo = (context: CoreContext, page: "confirmar" | "retirar", parts: readonly (string | Uint8Array)[]) =>
  `${context.config.site.origin}/${page}#${parts.map((part) => (typeof part === "string" ? part : toBase64Url(part))).join(".")}`;

/**
 * The day's budget an email spends from its domain; none for exempt domains. Without it a domain that accepts mail for
 * any name (`a1@…`, `a2@…`) is past the per-mailbox limit. There are two budgets of the same size
 * (`admissionsPerDomainPerDay`): the signing routes share one and the withdrawal routes the other, so no amount of
 * signing from a domain can use up what its signers need to withdraw.
 */
type EmailDomainBudget = "ticket-email-domain" | "withdrawal-email-domain";

/**
 * The site-wide budget beside each domain budget, and the boot setting that caps it: the most emails of its
 * kind the site queues in a day, whatever their mailboxes and domains. A route names its domain budget, so no
 * email route is without a site-wide cap, and withdrawal emails never spend what signing emails do.
 */
const SITE_EMAIL_BUDGETS = {
  "ticket-email-domain": { budget: "signing-email", cap: "signingEmailsPerDay" },
  "withdrawal-email-domain": { budget: "withdrawal-email", cap: "withdrawalEmailsPerDay" },
} as const satisfies Record<EmailDomainBudget, { budget: Budget; cap: keyof SiteConfig["rateLimits"] }>;

/**
 * The retry key of an email request: everything the email depends on (the route, the address, the request's own
 * fields) under the server secret, so it names neither the address nor the request. A request that changes any of them
 * is a new request and passes every check and quota again; the ticket signed for the same blinded token is the same
 * ticket, so a change sends another email but issues nothing twice.
 */
const emailRequestKey = (
  context: CoreContext,
  mailbox: Mailbox,
  route: string,
  fields: Readonly<Record<string, string | boolean | Uint8Array | undefined>>,
) =>
  context.secretBox.mac(
    "email-issuance-request",
    canonicalBytes({
      route,
      to: mailbox.delivery,
      ...Object.fromEntries(
        Object.entries(fields)
          .filter((entry) => entry[1] !== undefined)
          .map(([name, value]) => [name, value instanceof Uint8Array ? toBase64Url(value) : value]),
      ),
    }),
  );

/** An identical email request accepted before: answered as it was then, with no second email. */
function lookupAcceptedEmailRequest(context: CoreContext, requestHash: Uint8Array, now: Date) {
  return async () => ((await context.storage.getCachedIssuance(requestHash, now)) ? ok(undefined) : undefined);
}

/** What a route's own checks found: the epoch it issues for, the limits in force, and the day it counts on. */
interface IssuanceContext {
  epoch: TicketKeyRow;
  limits: LimitValues;
  day: Day;
}

/**
 * What an email reserves beyond its mailbox's send quota, and the email itself. "spent", for that quota or one
 * of the route's, is answered like an accepted request and remembered as one, with no email; "busy" is the
 * day's places taken.
 */
type Reservation = Result<
  { email: EmailQueueRow; rateKeys?: readonly Uint8Array[]; siteBudgets?: readonly SiteBudget[] },
  "busy" | "spent"
>;

/** One email route, as `issueEmail` runs it. */
interface EmailRoute<C extends IssuanceContext, P, E extends string> {
  /** Which of the day's two domain budgets the email spends, and with it which site-wide one (`SITE_EMAIL_BUDGETS`). */
  budget: EmailDomainBudget;
  /** The route's own checks. Each refusal is given only if no identical request was accepted meanwhile. */
  checkEligibility(): Promise<Result<C, E>>;
  /** The work done once every cheap check has passed: signing the ticket, and the email if nothing it carries is reserved. */
  prepare(checked: C): Promise<Result<P, "blinded-invalid">>;
  /** A refusal for every mailbox, checked again under the lock. */
  recheck?(transaction: StorageOperations): Promise<E | undefined>;
  /** Under the lock, after the mailbox's own quota: what this email reserves, and the email. */
  reserve(transaction: StorageOperations, checked: C, prepared: P): Promise<Reservation>;
}

/**
 * The sequence every email route follows, which decides who gets an email and what a refusal says. An exact retry is
 * answered as it was. Then the route's checks and the site's and the domain's budgets, whose refusals are given only if
 * no identical request was accepted meanwhile. Then one transaction: it locks the request and its quotas, looks for the
 * retry again, checks again what may have changed, reserves and remembers the request. With a quota spent it is
 * answered as accepted, with no email; otherwise the email is counted against its quotas and queued, then counted against
 * the site's budgets ("busy" once one is used up, which undoes the rest).
 */
async function issueEmail<C extends IssuanceContext, P, E extends string>(
  context: CoreContext,
  mailbox: Mailbox,
  request: { hash: Uint8Array; at: Date },
  route: EmailRoute<C, P, E>,
): Promise<Result<void, E | "busy" | "blinded-invalid">> {
  const { hash: requestHash, at: now } = request;
  const accepted = lookupAcceptedEmailRequest(context, requestHash, now);
  const replayed = await accepted();
  if (replayed) return replayed;
  const refuse = refuseUnlessAccepted(accepted);
  const checked = await route.checkEligibility();
  if (!checked.ok) return refuse(checked.error);
  const { epoch, limits, day } = checked.value;
  const site = SITE_EMAIL_BUDGETS[route.budget];
  const siteCap = context.config.rateLimits[site.cap];
  if ((await context.storage.budgetSpent(site.budget, SITE_WIDE, day)) >= siteCap) return refuse("busy" as const);
  const domainRateKey = await domainBudgetKey(context, limits, mailbox.bucket, day, route.budget);
  if (
    domainRateKey &&
    (await context.storage.budgetSpent("email", domainRateKey, day)) >= limits.admissionsPerDomainPerDay
  )
    return refuse("busy" as const);
  const prepared = await route.prepare(checked.value);
  if (!prepared.ok) return prepared;
  return context.storage.transaction(async (transaction): Promise<Result<void, E | "busy">> => {
    await transaction.lockEmailIssuance(requestHash, mailbox.rateKey, domainRateKey);
    if (await transaction.getCachedIssuance(requestHash, now)) return ok(undefined);
    const refused = await route.recheck?.(transaction);
    if (refused) return err(refused);
    if (
      domainRateKey &&
      (await transaction.budgetSpent("email", domainRateKey, day)) >= limits.admissionsPerDomainPerDay
    )
      return err("busy");
    const reserved: Reservation =
      (await transaction.budgetSpent("email", mailbox.rateKey, day, mailbox.sinceDay)) >= limits.emailsPerAddressPerWeek
        ? err("spent")
        : await route.reserve(transaction, checked.value, prepared.value);
    if (!reserved.ok && reserved.error === "busy") return err("busy");
    await transaction.putCachedIssuance(cacheEntry(context, epoch.epochId, requestHash));
    if (!reserved.ok) return ok(undefined);
    const { email, rateKeys = [], siteBudgets = [] } = reserved.value;
    for (const rateKey of [mailbox.rateKey, ...rateKeys, ...(domainRateKey ? [domainRateKey] : [])])
      await transaction.spendBudget("email", rateKey, day);
    await transaction.enqueueEmail(email);
    return spendSiteBudgets(transaction, day, [...siteBudgets, [site.budget, siteCap]]);
  });
}

/**
 * What a member's email route checks after its epoch: the day's limits and, when the email carries an
 * admission request, that request's checks (`admissionPrecheck`).
 */
async function checkAdmittingEmail(
  context: CoreContext,
  mailbox: Mailbox,
  epoch: TicketKeyRow,
  admissionBlinded: Uint8Array | undefined,
): Promise<Result<IssuanceContext & { gate: AdmissionGate | undefined }, "busy" | "no-epoch" | "blinded-invalid">> {
  const day = today(context);
  const { values: limits } = await currentLimits(context);
  if (!admissionBlinded) return ok({ epoch, limits, day, gate: undefined });
  const gate = await admissionPrecheck(context, epoch, mailbox, admissionBlinded, limits, day);
  return gate.ok ? ok({ epoch, limits, day, gate: gate.value }) : gate;
}

/** The admission place an email reserves when it carries an admission request: its signature, or why there is none. */
async function reserveIfAdmitting(
  context: CoreContext,
  transaction: StorageOperations,
  epoch: TicketKeyRow,
  gate: AdmissionGate | undefined,
): Promise<Result<Uint8Array | undefined, "spent" | "busy">> {
  return gate ? reserveAdmission(context, transaction, epoch, gate) : ok(undefined);
}

/** Email route: no session. The blind signature travels only in the delayed, generic email. */
export async function issueWithEmail(
  context: CoreContext,
  request: EmailRouteRequest,
): Promise<Result<void, IssuanceError>> {
  if (!PENDING_ID.test(request.pendingId)) return err("blinded-invalid");
  const admissionBlinded = request.admissionBlinded;
  const mailbox = await mailboxOf(context, request.email);
  if (mailbox === undefined) return err("email-invalid");
  const now = context.clock.now();
  // Retry of an accepted request: answer as before, send no second email. No signature is kept here.
  const requestHash = await emailRequestKey(context, mailbox, "ticket", {
    epochId: request.epochId,
    blinded: request.blinded,
    pendingId: request.pendingId,
    admissionBlinded,
    morePrivate: request.morePrivate,
  });
  return issueEmail(
    context,
    mailbox,
    { hash: requestHash, at: now },
    {
      // All ticket emails share this domain budget. Admission-bearing emails also reserve an admission place.
      budget: "ticket-email-domain",
      async checkEligibility() {
        const epoch = await requestedEpoch(context, request.epochId);
        return epoch.ok ? checkAdmittingEmail(context, mailbox, epoch.value, admissionBlinded) : epoch;
      },
      // The ticket is signed only after those cheap checks: a full day costs no signing.
      async prepare({ epoch }) {
        const blindSignature = await signBlinded(context, epoch, request.blinded);
        return blindSignature ? ok(blindSignature) : err("blinded-invalid");
      },
      async reserve(transaction, { epoch, gate }, blindSignature) {
        const admission = await reserveIfAdmitting(context, transaction, epoch, gate);
        if (!admission.ok) return admission;
        const admissionSignature = admission.value;
        return ok({
          siteBudgets: gate ? [admissionPlace(gate)] : [],
          email: await queuedEmail(context, {
            to: mailbox.delivery,
            link: linkTo(context, "confirmar", [
              request.pendingId,
              epoch.epochId,
              blindSignature,
              ...(admissionSignature ? [admissionSignature] : []),
            ]),
            kind: "signature",
            morePrivate: request.morePrivate,
            locale: request.locale,
            requestedAt: now,
            epoch,
          }),
        });
      },
    },
  );
}

/**
 * A withdrawal confirmed by email: no session and no ticket, the ordinary per-mailbox quota, the same answer and delay
 * as ticket emails. The link carries only the id of the withdrawal kept sealed on the device, so neither the email nor
 * the link names a petition. An identity with no entry in an open generation (its group closed after a renewal) rejoins
 * in the same email: the request carries a blinded admission token, checked and counted as at signing.
 */
export async function issueWithdrawalEmail(
  context: CoreContext,
  request: {
    email: string;
    pendingId: string;
    morePrivate: boolean;
    locale?: string | undefined;
    epochId?: string | undefined;
    admissionBlinded?: Uint8Array | undefined;
  },
): Promise<Result<void, IssuanceError>> {
  if (!PENDING_ID.test(request.pendingId)) return err("blinded-invalid");
  const admissionBlinded = request.admissionBlinded;
  const mailbox = await mailboxOf(context, request.email);
  if (mailbox === undefined) return err("email-invalid");
  const now = context.clock.now();
  const requestHash = await emailRequestKey(context, mailbox, "withdrawal", {
    epochId: request.epochId,
    pendingId: request.pendingId,
    admissionBlinded,
    morePrivate: request.morePrivate,
  });
  return issueEmail(
    context,
    mailbox,
    { hash: requestHash, at: now },
    {
      budget: "withdrawal-email-domain",
      async checkEligibility() {
        const epoch = await currentEpoch(context);
        if (!epoch) return err("no-epoch" as const);
        if (admissionBlinded && epoch.epochId !== request.epochId) return err("epoch-changed" as const);
        return checkAdmittingEmail(context, mailbox, epoch, admissionBlinded);
      },
      prepare: async () => ok(undefined),
      async reserve(transaction, { epoch, gate }) {
        const admission = await reserveIfAdmitting(context, transaction, epoch, gate);
        if (!admission.ok) return admission;
        const admissionSignature = admission.value;
        return ok({
          siteBudgets: gate ? [admissionPlace(gate)] : [],
          email: await queuedEmail(context, {
            to: mailbox.delivery,
            link: linkTo(context, "retirar", [
              request.pendingId,
              ...(admissionSignature ? [epoch.epochId, admissionSignature] : []),
            ]),
            kind: "withdrawal",
            morePrivate: request.morePrivate,
            locale: request.locale,
            requestedAt: now,
          }),
        });
      },
    },
  );
}

/**
 * A request for a guest's email: signing or withdrawing without an account. `blinded` is a ticket for the
 * epoch's guest key (signing) or guest withdrawal key (withdrawing); each route signs with its own key only.
 */
export interface GuestEmailRequest {
  epochId: string;
  blinded: Uint8Array;
  email: string;
  morePrivate: boolean;
  locale?: string | undefined;
  /** Random client-chosen id of what the device keeps waiting for the email. */
  pendingId: string;
}

/** The retry-cache key of a guest request (`emailRequestKey`). */
const guestRequestHash = (
  context: CoreContext,
  mailbox: Mailbox,
  route: "guest" | "guest-withdrawal",
  request: GuestEmailRequest,
) =>
  emailRequestKey(context, mailbox, route, {
    epochId: request.epochId,
    blinded: request.blinded,
    pendingId: request.pendingId,
    morePrivate: request.morePrivate,
  });

/**
 * A guest signing email, in this order: retry, the switch, the day's guest places, the domain share, signing; then in
 * one transaction the switch and the domain again, the send quota, the guest quota (both answered like an accepted
 * request, with no email) and a place. The switch is checked after the retry, so an accepted request is answered the
 * same once it is off.
 */
export async function issueGuestEmail(
  context: CoreContext,
  request: GuestEmailRequest,
): Promise<Result<void, IssuanceError | "guest-disabled">> {
  if (!PENDING_ID.test(request.pendingId)) return err("blinded-invalid");
  const mailbox = await mailboxOf(context, request.email);
  if (mailbox === undefined) return err("email-invalid");
  const now = context.clock.now();
  const requestHash = await guestRequestHash(context, mailbox, "guest", request);
  return issueEmail(
    context,
    mailbox,
    { hash: requestHash, at: now },
    {
      budget: "ticket-email-domain",
      async checkEligibility() {
        const { values: limits } = await currentLimits(context);
        if (!limits.guestSignatures) return err("guest-disabled" as const);
        const epoch = await requestedEpoch(context, request.epochId);
        if (!epoch.ok) return epoch;
        const day = today(context);
        if ((await context.storage.budgetSpent("guest-email", SITE_WIDE, day)) >= limits.guestTicketsPerDay)
          return err("busy" as const);
        return ok({ epoch: epoch.value, limits, day });
      },
      async prepare({ epoch }) {
        const signature = await signBlinded(context, epoch, request.blinded, "guest");
        if (!signature) return err("blinded-invalid");
        const guestRateKey = await context.secretBox.mac("guest-ticket-rate", utf8(mailbox.bucket));
        const capsule: MailboxCapsule = {
          id: toBase64Url(context.random.bytes(16)),
          bucket: mailbox.bucket,
          until: expiryAfter(context, context.config.windows.pendingSignatureHours * 60).getTime(),
        };
        const email = await queuedEmail(context, {
          to: mailbox.delivery,
          link: linkTo(context, "confirmar", [
            "g",
            request.pendingId,
            epoch.epochId,
            signature,
            await mailboxKey(context, mailbox),
            await context.secretBox.seal(canonicalBytes(capsule), "mailbox-capsule"),
          ]),
          kind: "signature",
          morePrivate: request.morePrivate,
          locale: request.locale,
          requestedAt: now,
          epoch,
        });
        return ok({ email, guestRateKey });
      },
      async recheck(transaction) {
        return (await currentLimits(context, transaction)).values.guestSignatures ? undefined : "guest-disabled";
      },
      async reserve(transaction, { limits, day }, { email, guestRateKey }) {
        if (
          (await transaction.budgetSpent("email", guestRateKey, day, mailbox.sinceDay)) >=
          limits.guestTicketsPerAddressPerWeek
        )
          return err("spent");
        return ok({ email, rateKeys: [guestRateKey], siteBudgets: [["guest-email", limits.guestTicketsPerDay]] });
      },
    },
  );
}

/**
 * A guest withdrawal email: a ticket signed with the epoch's guest withdrawal key, which every guest notice redeems, so
 * notices cost what emails cost. The mailbox's send quota and its domain's withdrawal budget apply, never the guest
 * switch or the signing budgets: a signer can withdraw whatever signing is doing.
 */
export async function issueGuestWithdrawalEmail(
  context: CoreContext,
  request: GuestEmailRequest,
): Promise<Result<void, IssuanceError>> {
  if (!PENDING_ID.test(request.pendingId)) return err("blinded-invalid");
  const mailbox = await mailboxOf(context, request.email);
  if (mailbox === undefined) return err("email-invalid");
  const now = context.clock.now();
  const requestHash = await guestRequestHash(context, mailbox, "guest-withdrawal", request);
  return issueEmail(
    context,
    mailbox,
    { hash: requestHash, at: now },
    {
      budget: "withdrawal-email-domain",
      async checkEligibility() {
        const epoch = await requestedEpoch(context, request.epochId);
        if (!epoch.ok) return epoch;
        const { values: limits } = await currentLimits(context);
        return ok({ epoch: epoch.value, limits, day: today(context) });
      },
      async prepare({ epoch }) {
        const signature = await signBlinded(context, epoch, request.blinded, "guest-withdrawal");
        if (!signature) return err("blinded-invalid");
        return ok(
          await queuedEmail(context, {
            to: mailbox.delivery,
            link: linkTo(context, "retirar", [
              "g",
              request.pendingId,
              epoch.epochId,
              signature,
              await mailboxKey(context, mailbox),
            ]),
            kind: "withdrawal",
            morePrivate: request.morePrivate,
            locale: request.locale,
            requestedAt: now,
            epoch,
          }),
        );
      },
      reserve: async (_transaction, _checked, email) => ok({ email }),
    },
  );
}
