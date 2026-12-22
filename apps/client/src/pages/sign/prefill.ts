// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The signer's saved details: filling the form from this device's copy, and keeping what the form now says. */
import { canonicalize } from "@petitions/crypto";
import { byId, show } from "../../lib/site/dom.ts";
import { mergeSavedAddress } from "../../lib/signing/address.ts";
import { checkRecord, fillRecord } from "../../lib/signing/record-form.ts";
import { queueSavedDetails, savedDetailsOnDevice } from "../../lib/account/vault.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import { data, state, t } from "./context.ts";

/**
 * After the form is filled from saved details, the one thing left is the box saying they are the signer's.
 * Nothing is wrong, so it is pointed out as the next step (accent, not error, never "invalid") until ticked.
 */
export function pointToConsent(next: boolean): void {
  const box = byId<HTMLInputElement>("consent");
  show(byId("consent-next"), next);
  box.classList.toggle("next-step", next);
  if (next) box.setAttribute("aria-describedby", "consent-next");
  else box.removeAttribute("aria-describedby");
}

/**
 * Signed in: the saved details fill the form from this device's own copy, so nothing identifies the visit. A device
 * that holds an account offers to sign in first and fill the form; the passkey prompt then also signs, so Continue goes
 * straight on. Saving details is kept on this device now, and the account's next check-in stores them, never next to
 * this signature.
 */
const saveDetails = byId<HTMLInputElement>("save-details");
export async function prefill(unlocked: UnlockedAccount): Promise<boolean> {
  const details = await savedDetailsOnDevice(unlocked.accountId);
  if (!details || state.sealed) return false;
  fillRecord(data.fields, details);
  checkRecord(data.fields, t, "f", false);
  // Saved before: kept up to date unless the signer unticks it.
  saveDetails.checked = true;
  pointToConsent(!byId<HTMLInputElement>("consent").checked);
  return true;
}
/**
 * Adds this form's details to what is saved: fields this petition does not ask for are kept, and nothing is
 * queued (nor written at the next check-in) when nothing changed.
 */
export async function keepDetailsIfAsked(unlocked: UnlockedAccount): Promise<void> {
  if (!saveDetails.checked) return;
  const saved = (await savedDetailsOnDevice(unlocked.accountId).catch(() => undefined)) ?? {};
  const next = { ...saved, ...state.record };
  // An address this petition asked for only in part keeps the saved lines it did not ask for.
  for (const field of data.fields) {
    const text = state.record?.[field.id];
    if (field.address && data.addressParts && typeof text === "string")
      next[field.id] = mergeSavedAddress(saved[field.id], text, field.address.parts, data.addressParts);
  }
  if (sameRecord(saved, next)) return;
  await queueSavedDetails(unlocked.accountId, next).catch(() => undefined);
}
const sameRecord = (a: Record<string, unknown>, b: Record<string, unknown>) => canonicalize(a) === canonicalize(b);
