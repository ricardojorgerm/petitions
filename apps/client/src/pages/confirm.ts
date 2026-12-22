// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Email-link completion and explicit, bounded retries on this browser. A guest's link (signed without an account) is
 * handled before anything else, so its receipt can be settled even after the pending signature expired.
 */
import { plural } from "@petitions/core/i18n";
import { receivedPresentation, renderSigningProgress } from "@petitions/rendering";
import { makeCodesCopyable } from "../lib/account/recovery-code.ts";
import { loadPageScript } from "../lib/site/page-script.ts";
import type { GuestAdoption } from "./guest-adopt.ts";
import { loadDevicePrivacy } from "../lib/site/load-device-privacy.ts";
import type { PetitionDocument } from "@petitions/core";
import { renderCompletionSharing, celebrate } from "../lib/sharing/sharing.ts";
import { showAuthorThanks } from "../lib/signing/thanks.ts";
import { formatRecoveryCode, fromBase64Url } from "@petitions/crypto";
import { errorCode, errorMessage } from "../lib/site/api.ts";
import { byId, element, hide, petitionPath, show, status, setBusy, focusSection } from "../lib/site/dom.ts";
import { readPageData, type BasePageData } from "../lib/site/page.ts";
import {
  confirmationFromFragment,
  guestLinkFromFragment,
  pendingIsLive,
  type ConfirmationCredential,
  pendingSignatures,
} from "../lib/signing/confirmation.ts";
import { confirmGuest, type GuestConfirmation, type GuestLink } from "../lib/signing/guest-confirm.ts";
import { confirmMember, type MemberConfirmation } from "../lib/signing/member-confirm.ts";

const { data, t } = readPageData<BasePageData>();
loadDevicePrivacy();
makeCodesCopyable();
const confirmationLink = confirmationFromFragment(location.hash);
const guestConfirmationLink = guestLinkFromFragment(location.hash);
history.replaceState(null, "", location.pathname); // No credential in history, even on a failed attempt.
let busy = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const returnLink = (slug: string) => element("a", { href: petitionPath(slug) }, t.t("confirm.return"));

async function confirmAccountSignature(
  pendingId: string,
  offered?: ConfirmationCredential,
  automatic = false,
): Promise<void> {
  if (busy) return;
  busy = true;
  clearTimeout(retryTimer);
  if (!automatic) status(t.t("confirm.working"));
  const controls = byId("confirm-recovery");
  for (const button of controls.querySelectorAll<HTMLButtonElement>("button")) setBusy(button, true);
  const retry = (again = false) => confirmAccountSignature(pendingId, offered, again);
  try {
    if (navigator.locks)
      await navigator.locks.request(`petitions-confirm:${pendingId}`, { ifAvailable: true }, async (lock) => {
        if (lock) await settle(() => confirmMember(pendingId, offered, data, t), retry, automatic);
        else {
          status(t.t("confirm.anotherTab"), "info");
          controls.replaceChildren(retryButton(retry));
        }
      });
    else await settle(() => confirmMember(pendingId, offered, data, t), retry, automatic);
  } finally {
    busy = false;
    for (const button of controls.querySelectorAll<HTMLButtonElement>("button")) setBusy(button, false);
  }
}

/** A guest's link: confirms or settles it, and says what happened. Nothing here asks for an account. */
async function finishGuest(link: GuestLink): Promise<void> {
  if (busy) return;
  busy = true;
  renderSigningProgress(t, 3, true);
  status(t.t("confirm.working"));
  byId("confirm-recovery").replaceChildren();
  try {
    await settle(
      () => confirmGuest(link, data, t),
      () => finishGuest(link),
      false,
      link,
    );
  } finally {
    busy = false;
  }
}

/**
 * Confirms a link and says what happened. A failure a later try may pass offers that try; waiting for the public
 * clock tries again by itself (`retry(true)`).
 */
async function settle(
  confirm: () => Promise<MemberConfirmation | GuestConfirmation>,
  retry: (automatic?: boolean) => Promise<void>,
  automatic: boolean,
  guest?: GuestLink,
): Promise<void> {
  hide(byId("done-message"));
  try {
    showOutcome(await confirm(), retry, guest);
  } catch (error) {
    hide(byId("proof-progress"));
    const code = errorCode(error);
    const awaitingClock = code === "admission-pending";
    status(
      awaitingClock
        ? plural(t, "confirm.waitingClock", data.publicSlotMinutes, { minutes: data.publicSlotMinutes })
        : code === "confirmation-expired"
          ? t.t("confirm.expired")
          : errorMessage(error, t),
      awaitingClock ? "info" : "error",
    );
    if (awaitingClock)
      retryTimer = setTimeout(() => void retry(true).catch((error) => status(errorMessage(error, t), "error")), 15_000);
    byId("confirm-recovery").replaceChildren(...(code === "confirmation-expired" ? [] : [retryButton(retry)]));
    if (!automatic) focusSection(byId("status"));
  }
}

/** What a member's or a guest's link settled. Only an outcome a later try may change offers `retry`. */
function showOutcome(
  result: MemberConfirmation | GuestConfirmation,
  retry: () => Promise<void>,
  guest?: GuestLink,
): void {
  hide(byId("proof-progress"));
  const controls = byId("confirm-recovery");
  controls.replaceChildren();
  switch (result.outcome) {
    case "received":
      return showDone(result, guest);
    case "already-signed":
      status(t.t(guest ? "confirm.guest.alreadySigned" : "confirm.alreadySigned"), "info");
      return controls.replaceChildren(returnLink(result.slug));
    case "earlier-unknown":
      status(t.t("confirm.guest.earlierUnknown"), "info");
      return controls.replaceChildren(retryButton(retry), returnLink(result.slug));
    case "unknown":
      status(t.t("sign.unknownOutcome"), "warn");
      return controls.replaceChildren(retryButton(retry), returnLink(result.slug));
    case "expired":
      status(t.t("confirm.expired"), "error");
      return controls.replaceChildren(returnLink(result.slug));
    case "refused":
      status(errorMessage(result.error, t), "error");
      return controls.replaceChildren(returnLink(result.slug));
    case "gone":
      return status(t.t("confirm.gone"), "error");
    case "other-browser":
      return status(t.t("confirm.guest.otherBrowser"), "info");
  }
}

/** Received: the usual completion screen; for a guest, the withdrawal code in a fold, and an account offered. */
function showDone(
  result: Extract<MemberConfirmation | GuestConfirmation, { outcome: "received" }>,
  guest?: GuestLink,
): void {
  status("");
  receivedPresentation(t, Boolean(guest));
  celebrate(byId("done-message"), t.t("confirm.done"));
  show(byId("done-message"));
  const pending = result.pending;
  if (pending) {
    const document = JSON.parse(pending.documentSnapshot) as PetitionDocument;
    showAuthorThanks(document, pending.textLocale ?? t.locale, t);
    const text = document.translations[pending.textLocale ?? t.locale] ?? document;
    renderCompletionLinks(text.title, pending.slug);
    remember({ title: text.title, slug: pending.slug, at: Date.now() });
  }
  if ("receipt" in result) {
    if (!pending) renderCompletionLinks(result.receipt.title, result.receipt.slug);
    byId("guest-code-value").textContent = formatRecoveryCode(fromBase64Url(result.receipt.secret));
    show(byId("guest-code"));
  }
  if (guest?.credential.capsule) offerAccount(guest);
  focusSection(byId("done-message"));
}

/**
 * Offers an account, made by its own bundle: loaded now, so the click that makes it is the user's own, and
 * handed the mailbox key and capsule in memory, never stored.
 */
function offerAccount(link: GuestLink): void {
  const { mailboxKey, capsule } = link.credential;
  // Shown once its script is here: a button pressed before would do nothing.
  loadPageScript("guest-adopt-script").then(
    () => {
      window.dispatchEvent(
        new CustomEvent<GuestAdoption>("petitions:guest-adopt", { detail: { mailboxKey, capsule: capsule! } }),
      );
      show(byId("guest-account"));
    },
    (error: unknown) => status(errorMessage(error, t), "error"),
  );
}

function retryButton(retry: () => Promise<void>): HTMLButtonElement {
  const button = element("button", { type: "button" }, t.t("confirm.retry"));
  button.addEventListener("click", () => void retry().catch((error) => status(errorMessage(error, t), "error")));
  return button;
}
/** The completion screen's sharing and way back (also shown again after a language switch in this tab). */
function renderCompletionLinks(title: string, slug: string): void {
  renderCompletionSharing(t, title, data.origin + petitionPath(slug));
  hide(byId("confirm-device-hint"));
  byId("confirm-petition-link").replaceChildren(returnLink(slug));
  show(byId("confirm-petition-link"));
}
/**
 * A finished confirmation is kept for 30 minutes in this tab only (sessionStorage: gone when the tab closes),
 * so switching the site's language on the completion screen shows it again instead of "already handled".
 */
type SavedCompletionView = { title: string; slug: string; at: number };
const DONE_KEY = "confirm:done";
function remember(done: SavedCompletionView): void {
  try {
    sessionStorage.setItem(DONE_KEY, JSON.stringify(done));
  } catch {
    // Storage refused (private mode): the screen just will not come back after a reload.
  }
}
function recalled(): SavedCompletionView | undefined {
  try {
    const done = JSON.parse(sessionStorage.getItem(DONE_KEY) ?? "null") as SavedCompletionView | null;
    if (done && Date.now() - done.at < 30 * 60_000) return done;
    sessionStorage.removeItem(DONE_KEY);
  } catch {
    // Nothing to recall.
  }
  return undefined;
}
async function start(): Promise<void> {
  // First: a guest's receipt may still need settling after its pending signature expired.
  if (guestConfirmationLink) {
    await finishGuest(guestConfirmationLink);
    return;
  }
  if (confirmationLink) {
    await confirmAccountSignature(confirmationLink.pendingId, confirmationLink.credential);
    return;
  }
  const done = recalled();
  if (done) {
    receivedPresentation(t);
    celebrate(byId("done-message"), t.t("confirm.done"));
    show(byId("done-message"));
    renderCompletionLinks(done.title, done.slug);
    return;
  }
  const recoverable = (await pendingSignatures.list()).filter(
    (item) => pendingIsLive(item.value, data.pendingSignatureHours) && item.value.confirmation,
  );
  if (!recoverable.length) {
    status(t.t("confirm.gone"), "error");
    return;
  }
  status(t.t("confirm.retryHint"));
  for (const { value: pending } of recoverable)
    byId("confirm-recovery").append(
      element(
        "div",
        {},
        element("p", {}, pending.title),
        retryButton(() =>
          pending.kind === "guest"
            ? finishGuest({ pendingId: pending.pendingId, credential: pending.confirmation! })
            : confirmAccountSignature(pending.pendingId),
        ),
      ),
    );
}
void start().catch((error) => status(errorMessage(error, t), "error"));
