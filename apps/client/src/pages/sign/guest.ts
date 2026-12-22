// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Signing as a guest: no account, an email step second, and a withdrawal secret kept until the link confirms it. */
import {
  GUEST_SECRET_BYTES,
  canonicalize,
  guestWithdrawalTag,
  randomBytes,
  randomToken,
  toBase64Url,
  toHex,
} from "@petitions/crypto";
import { ApiError } from "../../lib/site/api.ts";
import { byId, show, status } from "../../lib/site/dom.ts";
import { prepareTicketInWorker } from "../../lib/site/signing-worker-client.ts";
import type { EpochKey } from "../../lib/membership/groups.ts";
import { withWeekKey } from "../../lib/membership/week-key.ts";
import { requestEmail } from "../../lib/signing/attempts.ts";
import { sealSignerRecord } from "../../protocol/record.ts";
import { storeTicket } from "../../protocol/ticket.ts";
import { pendingSignatures, type GuestPendingSignature } from "../../lib/signing/confirmation.ts";
import { data, goToStep, state, t } from "./context.ts";
import { emailAddress, showWaiting } from "./email.ts";

/**
 * A guest's email step, second in the progress: no account is asked for, and the link that confirms it is
 * the only proof. Signing in stays one button away.
 */
export function showGuestEmailStep(): void {
  show(byId("guest-account"));
  goToStep(2, 3);
  status("");
}

/**
 * A guest's email request: a ticket for the epoch's logged guest key, kept with the sealed record and the
 * withdrawal secret until the link confirms it. No account, no check of earlier signatures here: the link
 * checks this mailbox's own receipts, which nobody else on this browser can read.
 */
export async function signAsGuest(): Promise<void> {
  const email = emailAddress();
  return withWeekKey((epoch) => requestWith(email, epoch));
}

async function requestWith(email: string, epoch?: EpochKey): Promise<void> {
  const epochPublicKeySpki = epoch?.keys.guest;
  if (!epoch || !epochPublicKeySpki) throw new ApiError("guest-not-ready", t.t("sign.guest.notReady"), 400);
  const ticket = await prepareTicketInWorker({ epochId: epoch.epochId, epochPublicKeySpki });
  // Sealed here, where the signer is known to be a guest: the record carries the withdrawal tag, and
  // `state.sealed` stays a member's for whoever signs in instead.
  const { petitionId, petitionPublicKey, versionHash } = state.verified!;
  const secret = randomBytes(GUEST_SECRET_BYTES);
  const sealed = await sealSignerRecord(petitionPublicKey, versionHash, state.record!, {
    guestTag: toHex(await guestWithdrawalTag(petitionId, secret)),
  });
  const pendingId = randomToken(16);
  const pending: GuestPendingSignature = {
    kind: "guest",
    pendingId,
    petitionId,
    slug: data.slug,
    title: data.title,
    versionHash: toBase64Url(versionHash),
    ciphertext: toBase64Url(sealed.ciphertext),
    ciphertextHash: toBase64Url(sealed.ciphertextHash),
    ticket: storeTicket(ticket),
    secret: toBase64Url(secret),
    withdrawalsUntil: data.withdrawalsUntil,
    documentSnapshot: canonicalize(state.verified!.document),
    textLocale: data.textLocale,
    createdAt: Date.now(),
  };
  await pendingSignatures.put(pendingId, pending);
  const answer = await requestEmail(
    "/api/tickets/guest-email",
    {
      epochId: epoch.epochId,
      blinded: toBase64Url(ticket.blinded),
      email,
      morePrivate: byId<HTMLInputElement>("more-private").checked,
      pendingId,
    },
    () => pendingSignatures.delete(pendingId),
  );
  showWaiting(answer);
}
