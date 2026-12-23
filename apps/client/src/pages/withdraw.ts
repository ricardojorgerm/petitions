// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Withdrawal: one get() with PRF to unlock the identity, a cookie-less single-use challenge, a proof with the signing
 * scope and the withdraw label, and the same neutral answer whether or not you signed. On a petition that took
 * signatures without an account, a guest withdraws by an emailed link: the secret comes from this browser's receipt for
 * that mailbox, or from a withdrawal code.
 */
import { PENDING_ID, pendingLifetime } from "@petitions/core/constants";
import { loadDevicePrivacy } from "../lib/site/load-device-privacy.ts";
import { fromBase64Url, parseRecoveryCode } from "@petitions/crypto";
import { CodedError, errorMessage } from "../lib/site/api.ts";
import { byId, element, hide, setBusy, withBusy, show, sleep, status } from "../lib/site/dom.ts";
import { readPageData } from "../lib/site/page.ts";
import { commitmentFor } from "../lib/membership/prover.ts";
import { signIn, unlockOnDevice, type UnlockedAccount } from "../lib/account/index.ts";
import { identifiedRecently } from "../lib/site/identified.ts";
import { epochKeyById, inGroup } from "../lib/membership/groups.ts";
import { admitIdentity } from "../lib/membership/admission.ts";
import { looksLikeEmailAddress } from "../lib/site/email-address.ts";
import { guestLinkFromFragment, submitDelay } from "../lib/signing/confirmation.ts";
import { refusal, WITHDRAWAL } from "../lib/signing/attempts.ts";
import { sendMemberNotice, withdrawSignature } from "../lib/signing/member-withdraw.ts";
import { knownReceipts, syncReceipts } from "../lib/signing/state.ts";
import { showWaitCard } from "../lib/signing/wait-card.ts";
import {
  activeWithdrawal,
  owedAdmission,
  pendingWithdrawals,
  saveGuestWithdrawalCredential,
  requestGuestWithdrawal,
  requestMemberWithdrawal,
  withdrawWithGuestLink,
} from "../lib/signing/guest-withdraw.ts";
import { holdsGuestReceipts } from "../lib/signing/guest-receipts.ts";

import type { WithdrawPageData } from "@petitions/rendering";

const { data, t } = readPageData<WithdrawPageData>();
loadDevicePrivacy();

const button = maybeButton();
function maybeButton(): HTMLButtonElement | null {
  return document.getElementById("withdraw") as HTMLButtonElement | null;
}

const showWithdrawalError = (error: unknown) => status(errorMessage(error, t), "error");

/** Leaves the forms: what they asked for is done, or on its way. */
function leaveForms(): void {
  byId("proof-progress").classList.add("hidden");
  button?.classList.add("hidden");
  for (const id of ["withdraw-email", "guest-withdraw", "withdraw-account-title", "guest-code-form"]) {
    const section = document.getElementById(id);
    if (section) hide(section);
  }
}

function done(message: string): void {
  leaveForms();
  const element = byId("done-message");
  element.textContent = message;
  show(element);
}

/**
 * The email request is accepted: the card says when to expect the link and where it goes, from this page only.
 * Without a definite answer the email may still arrive, and the page says so.
 */
function awaitEmail(email: string, morePrivate: boolean, answer: "queued" | "maybe"): void {
  leaveForms();
  if (answer === "maybe") return status(t.t("sign.emailMaybe"), "warn");
  status("");
  byId("wait-address").textContent = email;
  showWaitCard(t, morePrivate);
}

/** The random wait before a withdrawal is sent, so it does not follow the link's click at once. */
const randomWait = () => sleep(submitDelay(data));

/** The email typed in `inputId`; undefined once the page said it is not an email address. */
function typedEmail(inputId: string): string | undefined {
  const email = byId<HTMLInputElement>(inputId).value.trim();
  if (looksLikeEmailAddress(email)) return email;
  status(t.t("error.email-invalid"), "error");
  return undefined;
}

/** The typed withdrawal code, `code` absent when none was typed; not ok once the page said it is not a code. */
function typedCode(): { ok: false } | { ok: true; code?: Uint8Array } {
  const text = (document.getElementById("guest-code") as HTMLInputElement | null)?.value.trim() ?? "";
  if (!text) return { ok: true };
  const code = parseRecoveryCode(text);
  if (code) return { ok: true, code };
  status(t.t("withdraw.guest.codeInvalid"), "error");
  return { ok: false };
}

document.getElementById("guest-withdraw-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const send = byId<HTMLButtonElement>("guest-withdraw-send");
  const email = typedEmail("guest-email");
  if (!email) return;
  // A typo in a code costs no email: it is checked before anything is sent.
  const typed = typedCode();
  if (!typed.ok) return;
  setBusy(send, true);
  try {
    if (!typed.code && !(await holdsGuestReceipts())) return askForCode(t.t("withdraw.guest.noReceipt"));
    const morePrivate = byId<HTMLInputElement>("guest-more-private").checked;
    const answer = await requestGuestWithdrawal(data, email, morePrivate, typed.code);
    byId<HTMLInputElement>("guest-email").value = "";
    byId<HTMLInputElement>("guest-code").value = "";
    awaitEmail(email, morePrivate, answer);
  } catch (error) {
    showWithdrawalError(error);
  } finally {
    // The code's bytes go once used; the pending withdrawal keeps its own sealed copy.
    typed.code?.fill(0);
    setBusy(send, false);
  }
});

const openCodeField = () => byId("guest-code-fold").setAttribute("open", "");

function askForCode(message: string): void {
  status(message, "info");
  openCodeField();
  byId("guest-code").focus();
}

/**
 * The guest withdrawal this page asked a code for. Kept here, not in the device store that other tabs write:
 * a code typed on this page goes with this page's withdrawal.
 */
let askedFor = "";

/** A guest withdrawal whose link was kept: sent now, or a code asked for when this browser has no receipt. */
async function withdrawGuest(pendingId: string, code?: Uint8Array): Promise<void> {
  status(t.t("confirm.working"));
  const outcome = await withdrawWithGuestLink(pendingId, randomWait, code);
  if (outcome === "needs-code") {
    askedFor = pendingId;
    show(byId("guest-code-form"));
    return askForCode(t.t("withdraw.guest.needsCode"));
  }
  await activeWithdrawal.delete();
  if (outcome === "gone") status(t.t("withdraw.gone"), "warn");
  else {
    status("");
    done(t.t("withdraw.received"));
  }
}

document.getElementById("guest-code-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const use = (event.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>("button[type=submit]")!;
  // One notice per link: a second submit waits for the first.
  if (use.disabled) return;
  setBusy(use, true);
  let code: Uint8Array | undefined;
  try {
    const typed = typedCode();
    code = typed.ok ? typed.code : undefined;
    if (!code || !askedFor) return;
    await withdrawGuest(askedFor, code);
    // The code went with the notice, which is kept for any retry: it leaves the page. After an error it stays,
    // so the person can try again.
    byId<HTMLInputElement>("guest-code").value = "";
  } catch (error) {
    showWithdrawalError(error);
  } finally {
    code?.fill(0);
    setBusy(use, false);
  }
});

button?.addEventListener("click", async () => {
  await withBusy(button, async () => {
    try {
      status(t.t("auth.waiting"));
      // The same rules as signing: unlock on the device when it can; right after an
      // identified request, the withdrawal goes by email instead.
      const local = await unlockOnDevice(data.rpId);
      const unlocked = local ?? (await signIn(data.rpId));
      // The author's signature opened the petition and stays: nothing is sent, the page says why.
      if (unlocked.keyring.petitionKeys[data.petitionId]) {
        status(t.t("withdraw.author"), "info");
        return;
      }
      const guestSecret = document.getElementById("guest-withdraw") && (await adoptedGuestSecret(unlocked, !local));
      if (guestSecret) {
        offerEmail(t.t("withdraw.guest.inAccount"), (email, morePrivate) =>
          requestGuestWithdrawal(data, email, morePrivate, fromBase64Url(guestSecret)),
        );
        return;
      }
      const { identitySecret } = unlocked.keyring;
      const byEmail = (rejoinCommitment?: string) => (email: string, morePrivate: boolean) =>
        requestMemberWithdrawal(data, email, morePrivate, identitySecret, rejoinCommitment);
      // An identity whose group closed after a renewal rejoins with one email confirmation.
      const commitment = await commitmentFor(fromBase64Url(identitySecret));
      if (!(await inGroup(data.eligibleGroup, commitment))) {
        offerEmail(t.t("withdraw.rejoin"), byEmail(commitment));
        return;
      }
      if (await identifiedRecently()) {
        offerEmail(t.t("sign.confirmByEmail"), byEmail());
        return;
      }
      status("");
      await withdrawSignature(data, identitySecret, t);
      done(t.t("withdraw.received"));
    } catch (error) {
      showWithdrawalError(error);
    }
  });
});

/**
 * The withdrawal secret of a guest signature the account took over: the account's own proof would not match it. A
 * device that knows of no signature here asks the site, since another device may have taken it over.
 */
async function adoptedGuestSecret(unlocked: UnlockedAccount, signedIn: boolean): Promise<string | undefined> {
  const receipts = await (signedIn ? syncReceipts : knownReceipts)(unlocked);
  const here = receipts.filter((receipt) => receipt.petitionId === data.petitionId);
  if (!here.length && !signedIn) return adoptedGuestSecret(await signIn(data.rpId), true);
  return here.find((receipt) => receipt.guest)?.guest?.secret;
}

function offerEmail(
  message: string,
  request: (email: string, morePrivate: boolean) => Promise<"queued" | "maybe">,
): void {
  leaveForms();
  show(byId("withdraw-email"));
  status(message, "info");
  const send = byId<HTMLButtonElement>("withdraw-email-send");
  send.addEventListener("click", async () => {
    const email = typedEmail("email");
    if (!email) return;
    await withBusy(send, async () => {
      try {
        const morePrivate = byId<HTMLInputElement>("more-private").checked;
        const answer = await request(email, morePrivate);
        byId<HTMLInputElement>("email").value = "";
        awaitEmail(email, morePrivate, answer);
      } catch (error) {
        showWithdrawalError(error);
      }
    });
  });
}

/**
 * The email link's fragment, read once and taken out of the address bar and history before anything is
 * awaited: it carries the link's credential, which must not stay there if the device store is slow or fails.
 * A retry on this page reads it from here.
 */
const openedLinkFragment = location.pathname === "/retirar" ? location.hash : "";
if (openedLinkFragment) history.replaceState(null, "", location.pathname);

/**
 * /retirar#<id>[.<epoch>.<admission signature>]: the email link. Opening it is the confirmation; an
 * identity that had no entry rejoins first, then the device sends its withdrawal.
 */
async function fromEmailLink(): Promise<void> {
  const guest = guestLinkFromFragment(openedLinkFragment);
  if (guest) {
    const kept = await saveGuestWithdrawalCredential(guest.pendingId, guest.credential);
    if (!kept) {
      status(t.t("withdraw.gone"), "warn");
      return;
    }
    await activeWithdrawal.put("", {
      id: guest.pendingId,
      expiresAt: Date.now() + pendingLifetime(data.pendingSignatureHours),
    });
    return withdrawGuest(guest.pendingId);
  }
  const [linkId = "", epochId, admissionSignature] = openedLinkFragment.slice(1).split(".");
  const active = await activeWithdrawal.get();
  const pendingId = linkId || (active && active.expiresAt > Date.now() ? active.id : "");
  const pending = PENDING_ID.test(pendingId) ? await pendingWithdrawals.get(pendingId) : undefined;
  // A guest withdrawal reopened without its fragment (a reload): its link was kept when first opened.
  if (pending?.kind === "guest") return withdrawGuest(pendingId);
  if (!pending || Date.now() - pending.createdAt > pendingLifetime(data.pendingSignatureHours)) {
    status(t.t("withdraw.gone"), "warn");
    return;
  }
  if (linkId) {
    pending.completion = {
      ...pending.completion,
      ...(epochId ? { epochId } : {}),
      ...(admissionSignature ? { admissionSignature } : {}),
    };
    await pendingWithdrawals.put(pendingId, pending);
    await activeWithdrawal.put("", {
      id: pendingId,
      expiresAt: pending.createdAt + pendingLifetime(data.pendingSignatureHours),
    });
  }
  status(t.t("confirm.working"));
  if (!pending.completion) return;
  const owed = owedAdmission(pending);
  if (owed) {
    const epoch = await epochKeyById(owed.epochId);
    if (!epoch) throw new CodedError("epoch-not-redeemable");
    await admitIdentity(owed.admission, epoch, owed.signature);
  }
  await randomWait();
  await sendMemberNotice(pendingId, pending, (keepBody) =>
    withdrawSignature({ ...data, ...pending }, pending.identitySecret, t, keepBody),
  );
  await activeWithdrawal.delete();
  document.getElementById("withdraw-retry")?.remove();
  status("");
  done(t.t("withdraw.received"));
}

async function finishFromEmail(): Promise<void> {
  try {
    await fromEmailLink();
  } catch (error) {
    showWithdrawalError(error);
    // A notice refused for good was forgotten: trying again cannot help.
    if (refusal(WITHDRAWAL, error) !== "final" && !document.getElementById("withdraw-retry")) {
      const retry = element("button", { id: "withdraw-retry", type: "button" }, t.t("withdraw.retry"));
      retry.addEventListener("click", async () => {
        await withBusy(retry, async () => {
          await finishFromEmail();
        });
      });
      byId("status").after(retry);
    }
  }
}
if (location.pathname === "/retirar") void finishFromEmail();
else if (document.getElementById("guest-withdraw"))
  void holdsGuestReceipts().then((held) => held || openCodeField(), showWithdrawalError);
