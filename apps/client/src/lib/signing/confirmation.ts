// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Bounded recovery of credentials already delivered by a confirmation email. */
import { HOUR, MAX_PENDING_HOURS, PENDING_ID, pendingLifetime } from "@petitions/core/constants";
import { fromBase64Url } from "@petitions/crypto";
import { restoreBlinding, type StoredTicket } from "../../protocol/ticket.ts";
import type { StoredAdmission } from "../membership/admission.ts";
import type { ReceiptCapsule } from "./state/receipts.ts";
import type { BasePageData } from "../site/page.ts";
import { ApiError } from "../site/api.ts";
import { epochKeyById } from "../membership/groups.ts";
import { finalizeBlindedTokenInWorker } from "../site/signing-worker-client.ts";
import { deviceTable, isAny, isNumber, isObject, isString, optional, shapedByKind } from "../site/device-tables.ts";
import { ATTEMPTS_LOCK } from "../site/locks.ts";

export interface PendingSignature {
  kind: "member";
  confirmation?: ConfirmationCredential & { notBefore: number };
  receiptCapsule: ReceiptCapsule;
  pendingId: string;
  accountId: string;
  petitionId: string;
  slug: string;
  title: string;
  eligibleGroup: string;
  versionHash: string;
  ciphertext: string;
  ciphertextHash: string;
  /** The signing ticket, carried through the sealed confirmation state. */
  ticket: StoredTicket;
  /** The admission request sent with the email, when this identity had no group entry. */
  admission?: StoredAdmission;
  identitySecret: string;
  documentSnapshot: string;
  textLocale?: string;
  createdAt: number;
  /** The exact submission body, kept before it is first sent (re-sent unchanged after a lost answer, once checked). */
  body?: unknown;
  /** Another signature of this account on the petition was sent first: the replacing attempt's reference (hex). */
  superseded?: string;
}

export interface ConfirmationCredential {
  epochId: string;
  signature: string;
  admissionSignature?: string;
  notBefore?: number;
}

/**
 * A guest signature waiting for its email link: no account and no identity, a ticket for the epoch's guest
 * key, and the withdrawal secret whose tag is sealed in the record.
 */
export interface GuestPendingSignature {
  kind: "guest";
  pendingId: string;
  petitionId: string;
  slug: string;
  title: string;
  /** base64url, like the member's. */
  versionHash: string;
  ciphertext: string;
  ciphertextHash: string;
  ticket: StoredTicket;
  /** The withdrawal secret `w`, base64url. */
  secret: string;
  /** The last day withdrawals may be accepted, which sets how long the receipt is kept. */
  withdrawalsUntil: string;
  documentSnapshot: string;
  textLocale?: string;
  createdAt: number;
  /** Saved from the link, before the page clears its fragment. */
  confirmation?: GuestCredential & { notBefore: number };
}

/** A signature waiting for its email link, an account's or a guest's. */
export type WaitingSignature = PendingSignature | GuestPendingSignature;
export const memberPending = (waiting: WaitingSignature | undefined): PendingSignature | undefined =>
  waiting?.kind === "member" ? waiting : undefined;
export const guestPending = (waiting: WaitingSignature | undefined): GuestPendingSignature | undefined =>
  waiting?.kind === "guest" ? waiting : undefined;

function decodeWaiting(stored: unknown): WaitingSignature | undefined {
  const common = {
    pendingId: isString,
    petitionId: isString,
    slug: isString,
    title: isString,
    versionHash: isString,
    ciphertext: isString,
    ciphertextHash: isString,
    ticket: isObject,
    documentSnapshot: isString,
    textLocale: optional(isString),
    createdAt: isNumber,
    confirmation: optional(isObject),
  };
  return shapedByKind<WaitingSignature>(stored, {
    guest: { ...common, secret: isString, withdrawalsUntil: isString },
    member: {
      ...common,
      receiptCapsule: isObject,
      accountId: isString,
      eligibleGroup: isString,
      admission: optional(isObject),
      identitySecret: isString,
      body: isAny,
      superseded: optional(isString),
    },
  });
}
/**
 * The signatures waiting for their email link, by pending id. Every read-then-write of one runs under the attempts'
 * lock, which the claim on a petition (`claimSignature`) takes too. An account's goes with the account; each goes three
 * days after it was made.
 */
export const pendingSignatures = /* @__PURE__ */ deviceTable<WaitingSignature>({
  prefix: "pending:",
  sealed: true,
  decode: decodeWaiting,
  scope: "account",
  expiresAt: (waiting) => waiting.createdAt + MAX_PENDING_HOURS * HOUR,
  lock: ATTEMPTS_LOCK,
  ownedBy: (waiting, account) => {
    const member = memberPending(waiting);
    return !!member && (member.accountId === account.accountId || member.identitySecret === account.identitySecret);
  },
});

/** What a guest link carries: the ticket's signature, the mailbox key `k_m` and, to sign, the mailbox capsule. */
export interface GuestCredential {
  epochId: string;
  signature: string;
  mailboxKey: string;
  capsule?: string;
}

export function pendingIsLive(pending: { createdAt: number }, hours: number, now = Date.now()): boolean {
  return Number.isFinite(pending.createdAt) && now < pending.createdAt + pendingLifetime(hours);
}

/** Whether another signature was sent first: one whose body went out may already count, so it is never replaced. */
export const isReplaced = (waiting: { body?: unknown; superseded?: string }): boolean =>
  waiting.body === undefined && waiting.superseded !== undefined;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A ticket signature in base64url; finishing it with the epoch's key checks its exact length. */
const SIGNATURE = /^[\w-]+$/;

/**
 * An email link's fragment split at its dots: after `marker`, a pending id, an epoch day and a ticket signature,
 * then at most `most` other parts (`rest`); `undefined` when it is not so.
 */
function linkParts(fragment: string, marker: string, most: number) {
  const link = fragment.replace(/^#/, "");
  if (!link.startsWith(marker)) return undefined;
  const [pendingId = "", epochId = "", signature = "", ...rest] = link.slice(marker.length).split(".");
  if (rest.length > most || !PENDING_ID.test(pendingId) || !DAY.test(epochId) || !SIGNATURE.test(signature))
    return undefined;
  return { pendingId, epochId, signature, rest };
}

/** The pending id and credential in an email link's fragment, or `undefined` when the fragment is malformed. */
export function confirmationFromFragment(
  fragment: string,
): { pendingId: string; credential: ConfirmationCredential } | undefined {
  const link = linkParts(fragment, "", 1);
  const [admissionSignature] = link?.rest ?? [];
  if (!link || (admissionSignature !== undefined && !SIGNATURE.test(admissionSignature))) return undefined;
  const { pendingId, epochId, signature } = link;
  return { pendingId, credential: { epochId, signature, ...(admissionSignature ? { admissionSignature } : {}) } };
}

/**
 * A guest link's fragment: `g.<pendingId>.<epochId>.<signature>.<k_m>`, and `.<capsule>` on a signing link.
 * The same shape for the confirmation and the withdrawal pages.
 */
export function guestLinkFromFragment(
  fragment: string,
): { pendingId: string; credential: GuestCredential } | undefined {
  const link = linkParts(fragment, "g.", 2);
  const [mailboxKey = "", capsule] = link?.rest ?? [];
  if (
    !link ||
    !/^[A-Za-z0-9_-]{43}$/.test(mailboxKey) ||
    (capsule !== undefined && !/^[A-Za-z0-9_-]{16,512}$/.test(capsule))
  )
    return undefined;
  const { pendingId, epochId, signature } = link;
  return { pendingId, credential: { epochId, signature, mailboxKey, ...(capsule ? { capsule } : {}) } };
}

/**
 * A link's ticket, unblinded and checked: the key that signed it must be the one the log announced for its
 * purpose, never one the site handed this browser alone. Whether the epoch still redeems is the site's to say,
 * by its own clock.
 */
async function finishLinkTicket(
  stored: StoredTicket,
  credential: { epochId: string; signature: string },
  purpose: "ticket" | "guest",
) {
  if (stored.epochId !== credential.epochId) throw new ApiError("ticket-invalid", "", 400);
  const epoch = await epochKeyById(credential.epochId);
  if (!epoch) throw new ApiError("confirmation-expired", "", 400);
  const key = epoch.keys[purpose];
  if (!key) throw new ApiError("ticket-key-unlogged", "", 400);
  const ticket = restoreBlinding(epoch.epochId, stored);
  return {
    epoch,
    ticket,
    ticketSignature: await finalizeBlindedTokenInWorker(ticket, key, fromBase64Url(credential.signature)),
  };
}

/** The random wait before a submission, so it does not follow what the person just did at once. */
export function submitDelay(data: Pick<BasePageData, "submitDelaySeconds">): number {
  const { min, max } = data.submitDelaySeconds;
  return 1000 * (min + Math.floor(Math.random() * (max - min + 1)));
}

/** Drawn once: reloads and failed attempts keep it, new fragments cannot shorten it. */
const notBeforeOf = (previous: number | undefined, data: Pick<BasePageData, "submitDelaySeconds">) =>
  previous ?? Date.now() + submitDelay(data);

/**
 * Adds the verified confirmation to the stored attempt. Verifying takes a while, and meanwhile another tab
 * may have sent this account's signature on the petition and marked this link replaced, kept this link's own
 * sent body, drawn the wait, or discarded the attempt: the confirmation goes onto what is stored now, never onto
 * what this page read, and an attempt discarded is not made again.
 */
async function persistVerifiedConfirmation<P extends WaitingSignature>(
  pending: P,
  credential: Omit<NonNullable<P["confirmation"]>, "notBefore">,
  data: Pick<BasePageData, "submitDelaySeconds">,
  same: (stored: WaitingSignature | undefined) => P | undefined,
): Promise<P & { confirmation: { notBefore: number } }> {
  let confirmed: (P & { confirmation: { notBefore: number } }) | undefined;
  await pendingSignatures.update(pending.pendingId, (stored) => {
    const current = same(stored);
    if (!current) return stored;
    const notBefore = notBeforeOf(current.confirmation?.notBefore, data);
    return (confirmed = { ...current, confirmation: { ...credential, notBefore } });
  });
  if (!confirmed) throw new ApiError("confirmation-expired", "", 400);
  return confirmed;
}

/** Every retry verifies credentials again. A cached flag or elapsed timer never authorizes signing. */
export async function verifyConfirmation(
  pending: PendingSignature,
  credential: ConfirmationCredential,
  data: Pick<BasePageData, "pendingSignatureHours" | "submitDelaySeconds">,
) {
  if (!pendingIsLive(pending, data.pendingSignatureHours)) throw new ApiError("confirmation-expired", "", 400);
  const { epoch, ticket, ticketSignature } = await finishLinkTicket(pending.ticket, credential, "ticket");
  if (pending.admission) {
    if (!credential.admissionSignature || !epoch.keys.admission) throw new ApiError("ticket-key-unlogged", "", 400);
    await finalizeBlindedTokenInWorker(
      restoreBlinding(epoch.epochId, pending.admission),
      epoch.keys.admission,
      fromBase64Url(credential.admissionSignature),
    );
  }
  const confirmed = await persistVerifiedConfirmation(pending, credential, data, memberPending);
  return { pending: confirmed, epoch, ticket, ticketSignature, notBefore: confirmed.confirmation.notBefore };
}

/** The guest's: the same checks, for a ticket signed with the epoch's guest key. */
export async function verifyGuestConfirmation(
  pending: GuestPendingSignature,
  credential: GuestCredential,
  data: Pick<BasePageData, "pendingSignatureHours" | "submitDelaySeconds">,
) {
  if (!pendingIsLive(pending, data.pendingSignatureHours)) throw new ApiError("confirmation-expired", "", 400);
  const { ticket, ticketSignature } = await finishLinkTicket(pending.ticket, credential, "guest");
  const confirmed = await persistVerifiedConfirmation(pending, credential, data, guestPending);
  return { pending: confirmed, ticket, ticketSignature, notBefore: confirmed.confirmation.notBefore };
}
