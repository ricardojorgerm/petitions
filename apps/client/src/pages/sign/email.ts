// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The email route: a ticket and, when needed, an admission request, confirmed by the link the email carries. */
import { canonicalize, fromBase64Url, randomToken, toBase64Url } from "@petitions/crypto";
import { ApiError } from "../../lib/site/api.ts";
import { byId, hide } from "../../lib/site/dom.ts";
import { commitmentFor } from "../../lib/membership/prover.ts";
import { prepareTicketInWorker } from "../../lib/site/signing-worker-client.ts";
import { prepareAdmission, type StoredAdmission } from "../../lib/membership/admission.ts";
import { looksLikeEmailAddress } from "../../lib/site/email-address.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import { inGroup, type EpochKey } from "../../lib/membership/groups.ts";
import { withWeekKey } from "../../lib/membership/week-key.ts";
import { bindSharing } from "../../lib/sharing/sharing.ts";
import { sealReceiptCapsule, settleAttempt, startAttempt } from "../../lib/signing/state.ts";
import { requestEmail } from "../../lib/signing/attempts.ts";
import { showWaitCard } from "../../lib/signing/wait-card.ts";
import { storeTicket, type PreparedTicket } from "../../protocol/ticket.ts";
import { pendingSignatures, type PendingSignature } from "../../lib/signing/confirmation.ts";
import { data, finish, settledElsewhere, state, t } from "./context.ts";
import { resolveExistingSignatureAttempt, receiptFor } from "./allowance.ts";

async function prepareTicket(epoch?: EpochKey): Promise<PreparedTicket> {
  if (!epoch) throw new ApiError("no-epoch", t.t("sign.guest.notReady"), 400);
  // Only the key announced in the public log, never one the site might hand this browser alone.
  const epochPublicKeySpki = epoch.keys.ticket;
  if (!epochPublicKeySpki) throw new ApiError("ticket-key-unlogged", "", 400);
  return prepareTicketInWorker({ epochId: epoch.epochId, epochPublicKeySpki });
}

/**
 * An identity without an entry in an open generation of the group asks for one in the same email. Whether it
 * has one is known from the members every signer downloads; no request says so.
 */
async function prepareAdmissionIfNeeded(
  unlocked: UnlockedAccount,
  epoch: EpochKey,
): Promise<StoredAdmission | undefined> {
  const commitment = await commitmentFor(fromBase64Url(unlocked.keyring.identitySecret));
  if (await inGroup(data.eligibleGroup, commitment)) return undefined;
  return prepareAdmission(epoch, commitment);
}

/** The address typed for the confirmation link, roughly checked here; the site checks it properly. */
export function emailAddress(): string {
  const email = byId<HTMLInputElement>("email").value.trim();
  if (!looksLikeEmailAddress(email)) throw new ApiError("email-invalid", "", 400);
  return email;
}

/** After the email request: the waiting view, shown in place, or a word that the email may still arrive. */
export function showWaiting(answer: "queued" | "maybe"): void {
  if (answer === "maybe") return finish(t.t("sign.emailMaybe"), t.t("sign.emailSent.next"), [], "pending");
  byId<HTMLInputElement>("email").value = "";
  // Shown in place: loading a waiting page right after the email request would let the server tie the two.
  finish(t.t("share.wait"), "", [], "pending");
  hide(byId("step-1"));
  showWaitCard(t, byId<HTMLInputElement>("more-private").checked);
  bindSharing(t);
}

export async function signWithEmail(): Promise<void> {
  const email = emailAddress();
  // Only after this page's passkey prompt (startSigning, createAndSign), which unlocked the account.
  const unlocked = state.unlocked!;
  if (await resolveExistingSignatureAttempt(unlocked)) return;
  return withWeekKey((epoch) => requestWith(email, unlocked, epoch));
}

async function requestWith(email: string, unlocked: UnlockedAccount, epoch?: EpochKey): Promise<void> {
  const ticket = await prepareTicket(epoch);
  const admission = await prepareAdmissionIfNeeded(unlocked, epoch!);
  const pendingId = randomToken(16);
  const pending: PendingSignature = {
    kind: "member",
    pendingId,
    receiptCapsule: await sealReceiptCapsule(unlocked, { ...receiptFor(unlocked, "email", "received") }),
    textLocale: data.textLocale,
    accountId: unlocked.accountId,
    petitionId: state.verified!.petitionId,
    slug: data.slug,
    title: data.title,
    eligibleGroup: data.eligibleGroup,
    versionHash: toBase64Url(state.verified!.versionHash),
    ciphertext: toBase64Url(state.sealed!.ciphertext),
    ciphertextHash: toBase64Url(state.sealed!.ciphertextHash),
    ticket: storeTicket(ticket),
    ...(admission ? { admission } : {}),
    identitySecret: unlocked.keyring.identitySecret,
    documentSnapshot: canonicalize(state.verified!.document),
    createdAt: Date.now(),
  };
  const receipt = receiptFor(unlocked, "email", "started");
  if (await startAttempt(unlocked, receipt)) return settledElsewhere();
  await pendingSignatures.put(pendingId, pending);
  const answer = await requestEmail(
    "/api/tickets/email",
    {
      epochId: ticket.epochId,
      blinded: toBase64Url(ticket.blinded),
      email,
      morePrivate: byId<HTMLInputElement>("more-private").checked,
      pendingId,
      ...(admission ? { admissionBlinded: admission.blinded } : {}),
    },
    async () => {
      await settleAttempt(unlocked, receipt.ciphertextHash, "removed").catch(() => undefined);
      await pendingSignatures.delete(pendingId);
    },
  );
  // The email is on its way, or may be: a step here that fails now is not a failed request, or the button would be
  // offered again and a second press would send a second email. The attempt stays "started" until the link is opened.
  await settleAttempt(unlocked, receipt.ciphertextHash, "awaiting-email").catch(() => undefined);
  showWaiting(answer);
}
