// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Confirming a guest signature (made by email, without an account) from its email link. The link's mailbox key opens
 * this mailbox's receipts first: a second tap of a used link, or an attempt whose answer was lost, is settled from its
 * receipt alone. Otherwise the pending signature on this browser is confirmed (its ticket checked against the logged
 * guest key, its proof made with a throwaway identity, its random wait drawn once), then, under one lock across this
 * browser's tabs: the pending signature is read again; earlier unsettled attempts by this mailbox on this petition are
 * settled by re-sending their exact body; nothing is sent if this mailbox already signed or an earlier attempt is still
 * unknown; the receipt is written as "sending" before the body leaves, and only a definite answer changes it. The lock
 * is held until the first request has an answer, so no other tab can retry that body and make a refusal look conclusive.
 */
import { fromBase64Url, randomBytes, toHex } from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore-identity";
import type { Translator } from "@petitions/core/i18n";
import { settleKept, type Settled } from "./attempts.ts";
import { proveSignature } from "./complete.ts";
import {
  guestPending,
  pendingIsLive,
  pendingSignatures,
  verifyGuestConfirmation,
  type GuestCredential,
  type GuestPendingSignature,
} from "./confirmation.ts";
import { sleep } from "../site/dom.ts";
import {
  GUEST_RECEIPTS_LOCK,
  forgetGuestReceipt,
  guestReceiptExpiry,
  saveGuestReceipt,
  openGuestReceipts,
  markGuestReceiptReceived,
  type GuestReceipt,
  type OpenedGuestReceipt,
  type SendingGuestReceipt,
} from "./guest-receipts.ts";
import { exclusive } from "../site/locks.ts";
import type { BasePageData } from "../site/page.ts";
import { commitmentFor } from "../membership/prover.ts";
import { submissionBody } from "../../protocol/submission-body.ts";

const GUEST_SUBMISSIONS = "/api/submissions/guest";

export interface GuestLink {
  pendingId: string;
  credential: GuestCredential;
}

export type GuestConfirmation =
  /** Accepted, now or by an earlier tap of this link. `pending` is gone after an earlier tap. */
  | { outcome: "received"; receipt: GuestReceipt; pending?: GuestPendingSignature }
  /** This mailbox's signature on this petition was already accepted from this browser: nothing was sent. */
  | { outcome: "already-signed"; slug: string }
  /** An earlier attempt on this petition is still unknown: nothing was sent; try again shortly. */
  | { outcome: "earlier-unknown"; slug: string }
  /** Sent, with no definite answer yet: the same link or a retry settles it later. */
  | { outcome: "unknown"; slug: string }
  /**
   * Refused for good (a closed petition, an invalid ticket): the receipt and the pending signature are gone,
   * since sending again cannot help. A refusal a later try may pass (a rate limit) is thrown instead.
   */
  | { outcome: "refused"; slug: string; error: unknown }
  /** No pending signature here: the link was opened in another browser or device. */
  | { outcome: "other-browser" }
  | { outcome: "expired"; slug: string };

/** Sends a sending receipt's kept body and records what the answer settles. */
async function settle(
  mailboxKey: Uint8Array,
  stored: Pick<OpenedGuestReceipt, "key" | "expiresAt">,
  receipt: SendingGuestReceipt,
  retry: boolean,
): Promise<Settled> {
  // The body is kept 72 hours: after that only the log settles the attempt.
  const settled = await settleKept(receipt.body, retry, receipt, GUEST_SUBMISSIONS);
  if (settled.state === "refused") {
    await forgetGuestReceipt(stored.key);
    if (settled.verdict === "final") await pendingSignatures.delete(receipt.pendingId);
  } else if (settled.state === "received") {
    await saveGuestReceipt(mailboxKey, markGuestReceiptReceived(receipt), stored.expiresAt, stored.key);
    // Received: its pending signature, which holds the secret, is no longer something to retry.
    await pendingSignatures.delete(receipt.pendingId);
  }
  return settled;
}

/** A refusal for good is an outcome; one a later try may pass is thrown, and the page offers that try. */
function refused(settled: Extract<Settled, { state: "refused" }>, slug: string): GuestConfirmation {
  if (settled.verdict !== "final") throw settled.error;
  return { outcome: "refused", slug, error: settled.error };
}

/** The outcome of settling this link's own receipt (a second tap, or a lost answer). */
async function settleOwn(mailboxKey: Uint8Array, own: OpenedGuestReceipt): Promise<GuestConfirmation> {
  if (own.receipt.status === "received") return { outcome: "received", receipt: own.receipt };
  const settled = await settle(mailboxKey, own, own.receipt, true);
  if (settled.state === "refused") return refused(settled, own.receipt.slug);
  return settled.state === "received"
    ? { outcome: "received", receipt: markGuestReceiptReceived(own.receipt) }
    : { outcome: "unknown", slug: own.receipt.slug };
}

/** A guest's proof: a fresh identity, alone in its group, forgotten once the proof is made. */
async function throwawayProof(
  pending: GuestPendingSignature,
  token: Uint8Array,
  data: Pick<BasePageData, "treeDepth" | "artifacts">,
  t: Translator,
): Promise<SemaphoreProof> {
  const identitySecret = randomBytes(32);
  try {
    const signature = {
      identitySecret,
      commitments: [await commitmentFor(identitySecret)],
      petitionId: pending.petitionId,
      versionHash: fromBase64Url(pending.versionHash),
      ciphertextHash: fromBase64Url(pending.ciphertextHash),
      token,
    };
    return await proveSignature(signature, data, t);
  } finally {
    identitySecret.fill(0);
  }
}

export async function confirmGuest(
  link: GuestLink,
  data: Pick<BasePageData, "pendingSignatureHours" | "submitDelaySeconds" | "treeDepth" | "artifacts">,
  t: Translator,
): Promise<GuestConfirmation> {
  const mailboxKey = fromBase64Url(link.credential.mailboxKey);
  const ownReceipt = async () =>
    (await openGuestReceipts(mailboxKey)).find((item) => item.receipt.pendingId === link.pendingId);
  const pending = guestPending(await pendingSignatures.get(link.pendingId));

  let verified: Awaited<ReturnType<typeof verifyGuestConfirmation>> | undefined;
  let proof: SemaphoreProof | undefined;
  if (!(await ownReceipt())) {
    if (!pending) return { outcome: "other-browser" };
    if (!pendingIsLive(pending, data.pendingSignatureHours)) {
      await pendingSignatures.delete(link.pendingId);
      return { outcome: "expired", slug: pending.slug };
    }
    verified = await verifyGuestConfirmation(pending, link.credential, data);
    // Proved and waited before taking the lock, so another tab is not held up; the proof counts toward the wait.
    proof = await throwawayProof(verified.pending, verified.ticket.token, data, t);
    await sleep(Math.max(0, verified.notBefore - Date.now()));
  }

  return exclusive(GUEST_RECEIPTS_LOCK, async () => {
    const own = await ownReceipt();
    if (own) return settleOwn(mailboxKey, own);
    if (!verified || !proof) return { outcome: "other-browser" };
    const confirmed = verified.pending;
    const slug = confirmed.slug;
    // Read again after the wait: another tab may have settled or discarded it, or its time ran out.
    const current = guestPending(await pendingSignatures.get(link.pendingId));
    if (!current || !pendingIsLive(current, data.pendingSignatureHours)) {
      await pendingSignatures.delete(link.pendingId);
      return { outcome: "expired", slug };
    }
    const onThisPetition = async () =>
      (await openGuestReceipts(mailboxKey)).filter((item) => item.receipt.petitionId === confirmed.petitionId);

    for (const { receipt, ...stored } of await onThisPetition())
      if (receipt.status === "sending") await settle(mailboxKey, stored, receipt, true);
    const earlier = await onThisPetition();
    if (earlier.some((item) => item.receipt.status === "received")) {
      await pendingSignatures.delete(link.pendingId);
      return { outcome: "already-signed", slug };
    }
    if (earlier.length > 0) return { outcome: "earlier-unknown", slug };

    const receipt: SendingGuestReceipt = {
      petitionId: confirmed.petitionId,
      slug,
      title: confirmed.title,
      versionHash: toHex(fromBase64Url(confirmed.versionHash)),
      day: new Date().toISOString().slice(0, 10),
      ciphertextHash: toHex(fromBase64Url(confirmed.ciphertextHash)),
      secret: confirmed.secret,
      pendingId: link.pendingId,
      status: "sending",
      body: submissionBody({
        petitionId: confirmed.petitionId,
        versionHash: fromBase64Url(confirmed.versionHash),
        ciphertext: fromBase64Url(confirmed.ciphertext),
        ticket: verified.ticket,
        ticketSignature: verified.ticketSignature,
        proof,
      }),
    };
    const expiresAt = guestReceiptExpiry(receipt.day, confirmed.withdrawalsUntil);
    const key = await saveGuestReceipt(mailboxKey, receipt, expiresAt);
    const settled = await settle(mailboxKey, { key, expiresAt }, receipt, false);
    if (settled.state === "refused") return refused(settled, slug);
    return settled.state === "received"
      ? { outcome: "received", receipt: markGuestReceiptReceived(receipt), pending: confirmed }
      : { outcome: "unknown", slug };
  });
}
