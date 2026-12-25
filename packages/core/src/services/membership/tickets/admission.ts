// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Admission places: the checks before an email's transaction, the reservation inside it, and the upgrade that admits an
 * account made right after a guest signature with the link's capsule.
 */
import { blindedFitsKey, bytesEqual, fromUtf8, sha256, utf8 } from "@petitions/crypto";
import { SITE_WIDE } from "../../../budgets.ts";
import { ceilToSlot, type Day } from "../../../dates.ts";
import { type CoreContext, today } from "../../../context.ts";
import { type Err, err, ok, type Result } from "../../../result.ts";
import type { StorageOperations } from "../../../ports.ts";
import type { LimitValues, TicketKeyRow } from "../../../rows.ts";
import { isRedeemable, requestedEpoch, signBlinded } from "../epoch-keys.ts";
import { currentLimits, type SiteBudget, spendSiteBudgets } from "../../site/limits.ts";
import { domainBudgetKey, type MailboxCapsule, type MailboxQuota, mailboxQuotaForBucket } from "./mailbox.ts";

/** What the admission checks found before the email's transaction. */
export interface AdmissionGate {
  blinded: Uint8Array;
  day: Day;
  sinceDay: Day;
  limits: LimitValues;
  /** The email domain's keyed hash, unless the domain is exempt from the share. */
  domainKey: Uint8Array | undefined;
  /** The mailbox's admission quota key. */
  rateKey: Uint8Array;
}

/**
 * Admission checks, in this order: a token the key can sign, before any quota is read, so a refusal says nothing of
 * the mailbox; the site-wide cap and the email domain's share of the day ("busy", which says nothing about a person);
 * then, in the transaction, the per-mailbox quota and a place (`reserveAdmission`). The cheap checks come first, so a
 * full day costs no transaction and no signing. `day` is the day the operation's email counts on, so a request made
 * at midnight reserves its place on the same day as the rest of what it spends.
 */
export async function admissionPrecheck(
  context: CoreContext,
  epoch: TicketKeyRow,
  mailbox: MailboxQuota,
  blinded: Uint8Array,
  limits: LimitValues,
  day: Day,
): Promise<Result<AdmissionGate, "busy" | "no-epoch" | "blinded-invalid">> {
  if (epoch.destroyed) return err("no-epoch");
  if (!(await blindedFitsKey(epoch.keys.admission.publicKeySpki, blinded))) return err("blinded-invalid");
  const domainKey = await domainBudgetKey(context, limits, mailbox.bucket, day, "admission-domain");
  if ((await context.storage.budgetSpent("admission", SITE_WIDE, day)) >= limits.admissionsPerDay) return err("busy");
  if (
    domainKey &&
    (await context.storage.budgetSpent("admission-domain", domainKey, day)) >= limits.admissionsPerDomainPerDay
  )
    return err("busy");
  const rateKey = await context.secretBox.mac("email-admission-rate", utf8(mailbox.bucket));
  return ok({ blinded, day, sinceDay: mailbox.sinceDay, limits, domainKey, rateKey });
}

/**
 * What an admission reservation holds: the signed admission token, or why there is none: "spent" when the
 * mailbox's weekly admissions are used up (answered like an accepted request), "busy" when the day's places
 * are taken.
 */
export type AdmissionReservation = Result<Uint8Array, "spent" | "busy">;

/** The place of the day an admission takes. */
export const admissionPlace = ({ limits }: AdmissionGate): SiteBudget => ["admission", limits.admissionsPerDay];

/**
 * In the email's transaction: the mailbox's admission quota ("spent": the same success as an accepted request, with no
 * email and no place), then the domain share and the signed token. The caller takes the day's place
 * (`admissionPlace`) last; a refusal undoes the transaction.
 */
export async function reserveAdmission(
  context: CoreContext,
  transaction: StorageOperations,
  epoch: TicketKeyRow,
  gate: AdmissionGate,
): Promise<AdmissionReservation> {
  const { day, limits, domainKey, rateKey } = gate;
  if ((await transaction.budgetSpent("email", rateKey, day, gate.sinceDay)) >= limits.emailAdmissionsPerAddressPerWeek)
    return err("spent");
  if (
    domainKey &&
    !(await transaction.spendBudget("admission-domain", domainKey, day, limits.admissionsPerDomainPerDay))
  )
    return err("busy");
  const signature = await signBlinded(context, epoch, gate.blinded, "admission");
  if (!signature) throw new Error("admission token unsignable after its check");
  await transaction.spendBudget("email", rateKey, day);
  return ok(signature);
}

/**
 * A refusal given before an issuer's transaction looks once more for an identical request accepted since the
 * first look, which may have taken the last place meanwhile: a racing retry of an accepted request is
 * answered as accepted, never refused.
 */
export function refuseUnlessAccepted<A>(accepted: () => Promise<A | undefined>) {
  return async <E>(error: E): Promise<A | Err<E>> => (await accepted()) ?? err(error);
}

export interface AdmissionUpgradeRequest {
  /** The mailbox capsule from a guest confirmation link. */
  capsule: Uint8Array;
  epochId: string;
  admissionBlinded: Uint8Array;
}

export type AdmissionUpgradeError =
  | "capsule-invalid"
  | "capsule-used"
  | "quota-used"
  | "no-epoch"
  | "epoch-changed"
  | "epoch-not-redeemable"
  | "blinded-invalid"
  | "busy";

/** The capsule's contents, or undefined when it does not open under the server secret or has the wrong shape. */
async function openCapsule(context: CoreContext, sealed: Uint8Array): Promise<MailboxCapsule | undefined> {
  try {
    const capsule = JSON.parse(fromUtf8(await context.secretBox.open(sealed, "mailbox-capsule")));
    const { id, bucket, until } = capsule as Partial<MailboxCapsule>;
    return typeof id === "string" && typeof bucket === "string" && typeof until === "number"
      ? { id, bucket, until }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Joining the group right after a guest signature, without a second email: the capsule from that signature's link
 * proves the mailbox and is charged like an admission email (mailbox quota, domain share, a day's place). Each capsule
 * admits once. An exact retry is looked up first, so a lost answer can be retried after the day filled up or the
 * capsule ended: it gets the same signature and spends nothing more.
 */
export async function upgradeAdmission(
  context: CoreContext,
  request: AdmissionUpgradeRequest,
): Promise<Result<Uint8Array, AdmissionUpgradeError>> {
  const capsule = await openCapsule(context, request.capsule);
  if (!capsule) return err("capsule-invalid");
  const capsuleHash = await sha256(utf8(`mailbox-capsule:${capsule.id}`));
  const blindedHash = await sha256(request.admissionBlinded);
  /** The signature an earlier upgrade with this capsule already paid for, or a refusal if it was another request. */
  const earlier = async (store: Pick<StorageOperations, "getAdmissionUpgrade" | "getTicketKey">) => {
    const recorded = await store.getAdmissionUpgrade(capsuleHash);
    if (!recorded) return undefined;
    if (!bytesEqual(recorded.blindedHash, blindedHash) || recorded.epochId !== request.epochId)
      return err("capsule-used" as const);
    // A key kept past its redemption deadline (until it is destroyed) would sign an admission nobody can use.
    // Read through `store`: inside the transaction, the pool would have to give a second connection.
    const epoch = await store.getTicketKey(recorded.epochId);
    const signature =
      isRedeemable(epoch, context.clock.now()) &&
      (await signBlinded(context, epoch, request.admissionBlinded, "admission"));
    return signature ? ok(signature) : err("epoch-not-redeemable" as const);
  };
  const replayed = await earlier(context.storage);
  if (replayed) return replayed;
  const refuse = refuseUnlessAccepted(() => earlier(context.storage));

  if (context.clock.now().getTime() >= capsule.until) return refuse("capsule-invalid" as const);
  const requested = await requestedEpoch(context, request.epochId);
  if (!requested.ok) return refuse(requested.error);
  const epoch = requested.value;
  const quota = await mailboxQuotaForBucket(context, capsule.bucket);
  const day = today(context);
  const { values: limits } = await currentLimits(context);
  const checked = await admissionPrecheck(context, epoch, quota, request.admissionBlinded, limits, day);
  if (!checked.ok) return refuse(checked.error);
  return context.storage.transaction(async (transaction) => {
    await transaction.lockEmailIssuance(blindedHash, quota.rateKey);
    const again = await earlier(transaction);
    if (again) return again;
    const reserved = await reserveAdmission(context, transaction, epoch, checked.value);
    if (!reserved.ok) return err(reserved.error === "spent" ? ("quota-used" as const) : reserved.error);
    await transaction.insertAdmissionUpgrade({
      capsuleHash,
      blindedHash,
      epochId: epoch.epochId,
      // Kept while the capsule could be replayed and while the retry could still be signed.
      expiresAt: ceilToSlot(
        new Date(Math.max(capsule.until, epoch.redeemUntil.getTime())),
        context.settings().slotMinutes,
      ),
    });
    const placed = await spendSiteBudgets(transaction, day, [admissionPlace(checked.value)]);
    return placed.ok ? reserved : placed;
  });
}
