// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signing page. Every flow starts with data entry and sealing, with no prompt, so the user commits first. Steps 1 and 2
 * look the same whether or not this account already signed: nothing is checked and no passkey is asked for before
 * step 2. The routes: an existing account takes a ticket from this device's weekly allowance or goes by email (one
 * get() with PRF, proof when the link is opened); saved details fill the form from this device's copy, sending nothing;
 * a new account takes one create() with PRF and the email route; a guest, on a petition that accepts one, sees no
 * prompt at all (the email step comes second, and the link confirms it with a throwaway-identity proof), unless the
 * browser holds an account, which leads. One signature per account: after a fresh passkey assertion the browser checks
 * the account's own locked receipts, and if it already signed, nothing is sent. The site never learns the answer.
 */
import { makeCodesCopyable } from "../lib/account/recovery-code.ts";
import { loadDevicePrivacy } from "../lib/site/load-device-privacy.ts";
import { byId, hide, setBusy, withBusy, show, status } from "../lib/site/dom.ts";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import {
  accountInThisBrowser,
  cachedUnlocked,
  hasDeviceCopy,
  createAccount,
  signIn,
  unlockOnDevice,
} from "../lib/account/index.ts";
import { checkRecord, readRecord, watchCharacters, wireDocumentTypes } from "../lib/signing/record-form.ts";
import { loadAddressBlock, loadAreaPicker } from "../lib/site/load-area-picker.ts";
import { PublicationNotLogged, verifyPublishedPetition } from "../lib/signing/petition-check.ts";
import { sealSignerRecord } from "../protocol/record.ts";
import { data, fail, goToStep, state, t } from "./sign/context.ts";
import { keepDetailsIfAsked, pointToConsent, prefill } from "./sign/prefill.ts";
import { resolveExistingSignatureAttempt, signWithAllowance } from "./sign/allowance.ts";
import { signWithEmail } from "./sign/email.ts";
import { showGuestEmailStep, signAsGuest } from "./sign/guest.ts";
import { scrambleSealingExample } from "./sign/sealing-example.ts";

loadDevicePrivacy();
makeCodesCopyable();
scrambleSealingExample();
// Signatures waiting for the anonymity floor go when it is met.

// One box: the details are the signer's and true, and the author may use them only to deliver the petition.
const consent = byId<HTMLInputElement>("consent");
const continueButton = byId<HTMLButtonElement>("continue");
/**
 * Checked as the page opens and before anything is typed: the publication is the author's and in the public
 * log. Until then Continue waits and says so; it seals to the document kept here. Every failure is tried again
 * each half minute.
 */
async function verifyAtOpen(): Promise<void> {
  try {
    const verified = await verifyPublishedPetition(data.slug);
    if (verified) {
      const signed = verified.document;
      data.eligibleGroup = signed.eligibleGroup;
      data.fields = signed.signerFields;
      state.verified = verified;
      // The signed document decides as well as the page.
      state.allowsGuestSignatures = data.guest && signed.guestSignatures === true;
      status("", "info", "not-logged");
      return allowContinue();
    }
    status(t.t("sign.textChanged"), "error", "not-logged");
  } catch (error) {
    if (!(error instanceof PublicationNotLogged)) fail(error, "not-logged");
    else status(t.t("sign.notLoggedYet"), "warn", "not-logged");
  }
  setTimeout(verifyAtOpen, 30_000);
}
void verifyAtOpen();
/** The line at a disabled Continue says what it waits for: the box, then the check of the petition. */
function allowContinue(): void {
  continueButton.disabled = Boolean(state.sealed) || !state.verified || !consent.checked;
  const why = byId("continue-why");
  why.textContent = t.t(consent.checked ? "sign.checking" : "sign.continue.why");
  show(why, !consent.checked || !state.verified);
}
consent.addEventListener("change", () => {
  allowContinue();
  if (consent.checked) pointToConsent(false);
});
wireDocumentTypes(data.fields);
watchCharacters(byId("record-form"), data.fields, t);
byId("record-form").addEventListener("focusin", loadAreaPicker);
// At once, and again whenever the signer goes into the form, in case it did not arrive.
loadAddressBlock();
byId("record-form").addEventListener("focusin", loadAddressBlock);
byId("record-form").addEventListener("recordtypechange", () => checkRecord(data.fields, t, "f", false));
byId("record-form").addEventListener("focusout", () => checkRecord(data.fields, t, "f", false));
// A guest needs no passkey: the warning waits until one is asked for.
if (!data.guest && !browserSupportsWebAuthn()) status(t.t("sign.noPasskeys"), "warn");
// Saved details live in an account: the page hides the option from a guest until this browser shows it holds one.
const saveDetailsChoice = byId("save-details").closest("label")!;
const saveDetailsHelp = byId("save-details-help");

const returning = byId("returning");
/** Whether this browser holds an account: then it leads, even where a guest may sign. */
const accountHere = cachedUnlocked().then(async (cached) => {
  if (cached) {
    state.signedInTab = true;
    await prefill(cached);
  } else if (await hasDeviceCopy()) show(returning);
  else return false;
  show(saveDetailsChoice);
  show(saveDetailsHelp);
  return true;
});
const prefillButton = byId<HTMLButtonElement>("prefill");
prefillButton.addEventListener("click", async () => {
  await withBusy(prefillButton, async () => {
    try {
      status(t.t("auth.waiting"));
      const unlocked = await unlockOnDevice(data.rpId);
      if (!unlocked) {
        status("");
        hide(returning);
        return;
      }
      state.unlocked = unlocked;
      hide(returning);
      status(t.t((await prefill(unlocked)) ? "sign.prefilled" : "sign.prefillNone"), "info");
      document.querySelector<HTMLElement>("#record-form input, #record-form select")?.focus();
    } catch (error) {
      fail(error);
    }
  });
});

byId("record-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const blocking = checkRecord(data.fields, t);
  if (blocking.length > 0) {
    status(t.t(blocking[0]!.errorKey), "error");
    document.getElementById(`f-${blocking[0]!.fieldId}`)?.focus();
    return;
  }
  // Sealed and saved as read now: the form is locked before anything is awaited, and opens again only if
  // nothing was sealed.
  const record = (state.record = readRecord(data.fields));
  const locked = [...byId("record-form").querySelectorAll<HTMLInputElement>("input, select, button")].filter(
    (control) => !control.disabled,
  );
  for (const control of locked) control.disabled = true;
  setBusy(continueButton, true);
  try {
    // A member's record: who signs is not known yet, and a guest's route seals its own (see signAsGuest).
    state.sealed = await sealSignerRecord(state.verified!.petitionPublicKey, state.verified!.versionHash, record);
    show(byId("locked"));
    status("");
    // Signed in with this page's passkey prompt: nothing left to confirm, signing goes on, and the step's
    // heading says so (for screen readers; the progress bar shows it).
    const confirmed = Boolean(state.unlocked);
    if (confirmed) {
      const title = byId("step-2-title");
      title.textContent = t.t("sign.step2.signing");
      title.classList.add("visually-hidden");
      hide(byId("account-choices"));
      hide(byId("account-help"));
    } else if (state.allowsGuestSignatures && !(await accountHere)) {
      // No account here: the email is the next step, with signing in one link away.
      showGuestEmailStep();
      return;
    } else if (state.signedInTab) {
      // A tab signed in earlier still confirms with a passkey before signing (as for a withdrawal), but
      // there is no account to choose: one button, no "create an account".
      document.getElementById("create-account")?.classList.add("hidden");
      hide(byId("account-help"));
      byId("sign-in").textContent = t.t("sign.confirmPasskey");
    }
    goToStep(2);
    if (confirmed) void chooseAccount(startSigning);
  } catch (error) {
    fail(error);
  } finally {
    if (!state.sealed) for (const control of locked) control.disabled = false;
    setBusy(continueButton, false);
    allowContinue();
  }
});

/**
 * The account choice: signing in or creating an account. Both write `state.unlocked`, so one runs at a
 * time; every choice's button is held from before the first await until it fails or the page moves on.
 */
let choosing = false;
async function chooseAccount(choice: () => Promise<void>): Promise<void> {
  if (choosing) return;
  choosing = true;
  const buttons = ["sign-in", "create-account", "guest-sign-in", "submit"]
    .map((id) => document.getElementById(id))
    .filter((button) => button instanceof HTMLButtonElement);
  try {
    await withBusy(buttons, choice);
  } catch (error) {
    fail(error);
  } finally {
    choosing = false;
    // Still on this step (a failure, or an earlier attempt still unsettled): its buttons are there to try again.
    if (!byId("step-2").classList.contains("hidden")) show(byId("account-choices"));
  }
}

byId("sign-in").addEventListener("click", () => void chooseAccount(startSigning));

document.getElementById("guest-email")?.addEventListener("click", showGuestEmailStep);
document.getElementById("guest-sign-in")?.addEventListener("click", () => {
  if (!browserSupportsWebAuthn()) status(t.t("sign.noPasskeys"), "warn");
  else void chooseAccount(startSigning);
});

/**
 * The page decides the route itself and shows only the outcome:
 * nothing extra (one passkey prompt, the signature goes now) or "confirm by email". The device unlocks
 * from its own copy when it has one, so nothing identified is sent; otherwise the sign-in is the
 * identified moment, and the email route follows.
 */
async function startSigning(): Promise<void> {
  status(t.t("auth.waiting"));
  const unlocked = state.unlocked ?? (await unlockOnDevice(data.rpId)) ?? (await signIn(data.rpId));
  state.unlocked = unlocked;
  await keepDetailsIfAsked(unlocked);
  if (await resolveExistingSignatureAttempt(unlocked)) return;
  if (await signWithAllowance(unlocked)) return;
  showEmailStep();
}

/** The email route, with the reason left unsaid (captcha-style). */
function showEmailStep(): void {
  // Only after the passkey: someone else at this computer does not learn of the waiting signature.
  show(byId("earlier-waiting"), state.hasEarlierEmailAttempt === true);
  goToStep(3);
  // The step's heading says what comes next (focus lands on it); an earlier message would only repeat it.
  status("");
}

document.getElementById("create-account")?.addEventListener("click", () => void chooseAccount(createAndSign));

async function createAndSign(): Promise<void> {
  if ((await accountInThisBrowser()) && !confirm(t.t("account.createAnother"))) return;
  status(t.t("auth.creating"));
  const account = await createAccount();
  state.unlocked = account.unlocked;
  state.hasEarlierEmailAttempt = false;
  await keepDetailsIfAsked(account.unlocked);
  // The recovery code waits for the end of the signature (see finish), so signing is not interrupted.
  state.recoveryCode = account.recoveryCode;
  hide(byId("account-choices"));
  showEmailStep();
}

byId("confirm-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = byId<HTMLButtonElement>("submit");
  if (!state.sealed) return;
  await withBusy(submit, async () => {
    status(t.t("auth.waiting"));
    try {
      // A guest with no account unlocked here; anyone signed in, or any members-only petition, by email.
      await (state.allowsGuestSignatures && !state.unlocked ? signAsGuest() : signWithEmail());
    } catch (error) {
      fail(error);
    }
  });
});
