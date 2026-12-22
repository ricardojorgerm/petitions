// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The immediate route, with this device's weekly allowance, and what a fresh passkey assertion checks first:
 * whether this account already signed. The receipt each attempt keeps is made here.
 */
import { fromBase64Url, toHex } from "@petitions/crypto";
import { commitmentFor } from "../../lib/membership/prover.ts";
import { inGroup } from "../../lib/membership/groups.ts";
import { identifiedRecently } from "../../lib/site/identified.ts";
import { errorCode } from "../../lib/site/api.ts";
import { element, withBusy, status } from "../../lib/site/dom.ts";
import { collectAllowance, dropTicket, takeTicket } from "../../lib/membership/allowance.ts";
import {
  sealReceiptCapsule,
  keepRetry,
  ownSignature,
  settleAttempt,
  startAttempt,
  type Receipt,
} from "../../lib/signing/state.ts";
import { completeSignature, type CompletionInput } from "../../lib/signing/complete.ts";
import { finishAttempt, sendAndSettle, settlementOf } from "../../lib/signing/attempts.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import { data, fail, finish, settledElsewhere, state, t } from "./context.ts";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * The immediate route: a ticket from this device's weekly allowance, collected now if the device has none
 * (then the usual random wait comes before submitting). Returns false when it cannot be taken (just after an
 * identified request, outside the group, no ticket), so the caller uses email; a spent ticket is dropped.
 */
export async function signWithAllowance(unlocked: UnlockedAccount): Promise<boolean> {
  if (await identifiedRecently()) return false;
  if (!(await inGroup(data.eligibleGroup, await commitmentFor(fromBase64Url(unlocked.keyring.identitySecret)))))
    return false;
  const collection = await collectAllowance(unlocked, data);
  if (collection !== "have" && collection !== "collected") return false;
  const receipt = receiptFor(unlocked, "allowance", "started");
  if (await startAttempt(unlocked, receipt)) {
    settledElsewhere();
    return true;
  }
  for (;;) {
    const taken = await takeTicket(unlocked, toHex(state.sealed!.ciphertextHash));
    if (!taken) {
      await settleAttempt(unlocked, receipt.ciphertextHash, "removed");
      return false;
    }
    const input: CompletionInput = {
      receiptCapsule: await sealReceiptCapsule(unlocked, { ...receipt, status: "received" }),
      walletTicketKey: taken.storageKey,
      accountId: unlocked.accountId,
      petitionId: state.verified!.petitionId,
      slug: data.slug,
      title: data.title,
      eligibleGroup: data.eligibleGroup,
      versionHash: state.verified!.versionHash,
      ciphertext: state.sealed!.ciphertext,
      ciphertextHash: state.sealed!.ciphertextHash,
      ticket: taken.ticket,
      ticketSignature: taken.signature,
      identitySecret: unlocked.keyring.identitySecret,
      route: "allowance",
      randomDelay: collection === "collected",
      keepBody: (body) => keepRetry(unlocked, receipt.ciphertextHash, body, taken.storageKey),
    };
    const settled = await sendAndSettle(() => completeSignature(input, data, t), false);
    if (settled.state === "held") {
      showAlreadySigned(t.t("sign.settledElsewhere"));
      return true;
    }
    if (settled.state === "refused" && errorCode(settled.error) === "ticket-spent") {
      await dropTicket(unlocked, taken.ticket.epochId, taken.ticket.token);
      continue;
    }
    await settleAttempt(unlocked, receipt.ciphertextHash, settlementOf(settled)).catch(() => undefined);
    if (settled.state === "received") finish(t.t("sign.received"), t.t("sign.successBody"), [], "received");
    else if (settled.state === "unknown") offerRetry(unlocked, { ...receipt, hasRetry: true });
    else fail(settled.error);
    return true;
  }
}

export function receiptFor(unlocked: UnlockedAccount, route: Receipt["route"], status: Receipt["status"]): Receipt {
  return {
    accountId: unlocked.accountId,
    petitionId: state.verified!.petitionId,
    slug: data.slug,
    title: data.title,
    versionHash: toHex(state.verified!.versionHash),
    ciphertextHash: toHex(state.sealed!.ciphertextHash),
    day: today(),
    route,
    status,
  };
}

function showAlreadySigned(message: string): void {
  // The new record is dropped, never sent.
  delete state.sealed;
  finish(message, "", [
    element("a", { href: "/conta#signatures" }, t.t("account.signatures")),
    " · ",
    element("a", { href: `/${data.slug}/retirar` }, t.t("petition.withdraw")),
  ]);
}

/**
 * After a fresh assertion: the account's own record for this petition, never shown before.
 * A received signature stops the flow; an open attempt is finished or explained first.
 * Returns true when this page must not send a new signature.
 */
export async function resolveExistingSignatureAttempt(unlocked: UnlockedAccount): Promise<boolean> {
  // Authorship is already public. The retained management key recognizes it locally, without a lookup
  // or an anonymous-identity comparison (and is not a new permanent signature marker).
  if (unlocked.keyring.petitionKeys[data.petitionId]) {
    showAlreadySigned(t.t("sign.author"));
    return true;
  }
  if (state.hasEarlierEmailAttempt !== undefined) return false;
  const receipt = await ownSignature(unlocked, data.petitionId);
  if (!receipt) return false;
  if (receipt.status === "received") {
    showAlreadySigned(t.t("sign.alreadySigned", { day: t.day(receipt.day) }));
    return true;
  }
  // An attempt never sent (an email link still waiting, or one being prepared elsewhere) does not hold up
  // this one: whichever is sent first counts, and the other then refuses (see claimSignature).
  if (!receipt.hasRetry) {
    state.hasEarlierEmailAttempt = receipt.route === "email";
    return false;
  }
  // Sent without an answer, or an email link that can no longer be used: settle it now.
  status(t.t("sign.finishingEarlier"), "info");
  const outcome = await finishAttempt(unlocked, receipt);
  if (outcome === "received") {
    showAlreadySigned(t.t("sign.resumed"));
    return true;
  }
  if (outcome === "unknown") {
    status(t.t("sign.unknownOutcome"), "warn");
    return true;
  }
  return false;
}

/** The answer was lost: "try again" re-sends the same body, which cannot make a second signature. */
function offerRetry(unlocked: UnlockedAccount, receipt: Receipt): void {
  const button = element("button", { type: "button" }, t.t("sign.tryAgain"));
  button.addEventListener("click", async () => {
    await withBusy(button, async () => {
      try {
        const outcome = await finishAttempt(unlocked, receipt);
        if (outcome === "received") finish(t.t("sign.received"), t.t("sign.successBody"), [], "received");
        else if (outcome === "removed") status(t.t("sign.notArrived"), "warn");
        else status(t.t("sign.unknownOutcome"), "warn");
      } catch (error) {
        fail(error);
      }
    });
  });
  finish(t.t("sign.unknownOutcome"), "", [button], "pending");
}
