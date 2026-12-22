// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Confirming an account's signature from its email link. A body handed over before is sent again as kept,
 * whatever its age, since it may already count; a refusal forgets it and gives the signatures it replaced their turn.
 */
import { fromBase64Url, toHex } from "@petitions/crypto";
import type { Translator } from "@petitions/core/i18n";
import { sendAndSettle, settleKept, type Settled } from "./attempts.ts";
import { completeSignature, type CompletionInput } from "./complete.ts";
import {
  memberPending,
  pendingIsLive,
  pendingSignatures,
  verifyConfirmation,
  isReplaced,
  type ConfirmationCredential,
  type PendingSignature,
} from "./confirmation.ts";
import { claimSignature, releaseReplaced, rememberReceiptOnDevice } from "./state.ts";
import { ApiError } from "../site/api.ts";
import { sleep } from "../site/dom.ts";
import type { BasePageData } from "../site/page.ts";
import { admitIdentity } from "../membership/admission.ts";
import { isSubmissionBody } from "../../protocol/submission-body.ts";

export type MemberConfirmation =
  | { outcome: "received"; pending: PendingSignature }
  /** Another of the account's signatures on the petition was sent first: this one is forgotten. */
  | { outcome: "already-signed"; slug: string }
  /** Sent, with no definite answer yet: the same link or a retry settles it later. */
  | { outcome: "unknown"; slug: string }
  /** Refused for good: the link is forgotten. A refusal a later try may pass is thrown instead. */
  | { outcome: "refused"; slug: string; error: unknown }
  | { outcome: "expired"; slug: string }
  /** Not on this device, or no credential to confirm it with. */
  | { outcome: "gone" };

/**
 * Confirms an account's waiting signature from its email link and says what came of it; a refusal a later try may pass
 * is thrown.
 */
export async function confirmMember(
  pendingId: string,
  offered: ConfirmationCredential | undefined,
  data: BasePageData,
  t: Translator,
): Promise<MemberConfirmation> {
  const original = memberPending(await pendingSignatures.get(pendingId));
  if (!original) return { outcome: "gone" };
  if (isReplaced(original)) return replaced(original);
  const attempt = { petitionId: original.petitionId, ciphertextHash: toHex(fromBase64Url(original.ciphertextHash)) };
  // One that does not read as a body cannot be sent again: only the log can still settle it.
  if (original.body !== undefined) {
    const body = isSubmissionBody(original.body) ? original.body : undefined;
    const result = await settleKept(body, true, attempt);
    // The kept body went again: the receipt is remembered here.
    if (result.state === "received") await rememberReceiptOnDevice(original.receiptCapsule);
    return settled(original, result);
  }
  const credential = offered ?? original.confirmation;
  if (!pendingIsLive(original, data.pendingSignatureHours)) return expired(original);
  if (!credential) return { outcome: "gone" };
  const checked = await verifyConfirmation(original, credential, data);
  const pending = checked.pending;
  await sleep(Math.max(0, checked.notBefore - Date.now()));
  if (!pendingIsLive(pending, data.pendingSignatureHours)) return expired(pending);
  if (pending.admission && credential.admissionSignature)
    await admitIdentity(pending.admission, checked.epoch, credential.admissionSignature);
  const input: CompletionInput = {
    ...receiptOf(pending),
    eligibleGroup: pending.eligibleGroup,
    ciphertext: fromBase64Url(pending.ciphertext),
    ticket: checked.ticket,
    ticketSignature: checked.ticketSignature,
    identitySecret: pending.identitySecret,
    randomDelay: false,
    keepBody: async (body) => {
      if (!pendingIsLive(pending, data.pendingSignatureHours)) throw new ApiError("confirmation-expired", "", 400);
      // The first of this account's signatures on the petition to be sent counts (see claimSignature).
      return claimSignature(pending.accountId, pending.petitionId, attempt.ciphertextHash, async () => {
        await pendingSignatures.put(pendingId, { ...pending, body });
        return undefined;
      });
    },
  };
  return settled(pending, await sendAndSettle(() => completeSignature(input, data, t), false, attempt));
}

/** What the device remembers of a received signature. */
const receiptOf = (pending: PendingSignature) => ({
  receiptCapsule: pending.receiptCapsule,
  accountId: pending.accountId,
  petitionId: pending.petitionId,
  slug: pending.slug,
  title: pending.title,
  versionHash: fromBase64Url(pending.versionHash),
  ciphertextHash: fromBase64Url(pending.ciphertextHash),
  route: "email" as const,
});

async function expired(pending: PendingSignature): Promise<MemberConfirmation> {
  await pendingSignatures.delete(pending.pendingId);
  return { outcome: "expired", slug: pending.slug };
}

async function replaced(pending: PendingSignature): Promise<MemberConfirmation> {
  await pendingSignatures.delete(pending.pendingId).catch(() => undefined);
  return { outcome: "already-signed", slug: pending.slug };
}

/** Records what a send settled. */
async function settled(pending: PendingSignature, result: Settled): Promise<MemberConfirmation> {
  if (result.state === "received") {
    await pendingSignatures.delete(pending.pendingId);
    return { outcome: "received", pending };
  }
  if (result.state === "unknown") return { outcome: "unknown", slug: pending.slug };
  if (result.state === "held") return replaced(pending);
  // Refused: it never counted, so the signatures it replaced may be sent again.
  await releaseReplaced(pending.accountId, toHex(fromBase64Url(pending.ciphertextHash)));
  if (result.verdict === "final") {
    await pendingSignatures.delete(pending.pendingId);
    return { outcome: "refused", slug: pending.slug, error: result.error };
  }
  // A later try may pass: the link stays, without the refused body.
  await pendingSignatures.update(pending.pendingId, (stored) => {
    const current = memberPending(stored);
    if (!current) return stored;
    const { body: _refused, ...rest } = current;
    return rest;
  });
  throw result.error;
}
