// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An account made right after a guest signature, on the confirmation page: its own bundle, since most guests never open
 * it. The page hands it, in memory only, the link's mailbox key and capsule (event "petitions:guest-adopt"); nothing of
 * either is stored. One passkey prompt makes a new account or uses the one on this browser. It joins the group with the
 * capsule instead of a second email, charged like an admission email; if the day or the mailbox's quota is full it joins
 * at its first email confirmation instead. This mailbox's received receipts then become the account's, so its repeat
 * check and withdrawals cover them; the mailbox's own receipts stay, and other mailboxes' are never opened.
 */
import { MEMBERS_GROUP } from "@petitions/core/constants";
import { fromBase64Url } from "@petitions/crypto";
import { errorMessage, post } from "../lib/site/api.ts";
import { accountInThisBrowser, createAccount, unlockOnDevice, type UnlockedAccount } from "../lib/account/index.ts";
import { admitIdentity, prepareAdmission } from "../lib/membership/admission.ts";
import { byId, withBusy, show, status } from "../lib/site/dom.ts";
import { openGuestReceipts } from "../lib/signing/guest-receipts.ts";
import { readPageData, type BasePageData } from "../lib/site/page.ts";
import { commitmentFor } from "../lib/membership/prover.ts";
import { adoptGuestReceipt, syncReceipts } from "../lib/signing/state.ts";
import { currentEpochKey, inGroup } from "../lib/membership/groups.ts";

/** What the confirmation page hands over, in memory: both base64url, as the link carried them. */
export interface GuestAdoption {
  mailboxKey: string;
  capsule: string;
}

const { data, t } = readPageData<BasePageData>();

/** Joins the group without a second email. Answers whether it did; a refusal leaves joining to the next email. */
async function joinMembersWithCapsule(unlocked: UnlockedAccount, capsule: string): Promise<boolean> {
  const commitment = await commitmentFor(fromBase64Url(unlocked.keyring.identitySecret));
  if (await inGroup(MEMBERS_GROUP, commitment)) return true;
  const epoch = await currentEpochKey();
  if (!epoch) return false;
  const admission = await prepareAdmission(epoch, commitment);
  const request = { capsule, epochId: epoch.epochId, admissionBlinded: admission.blinded };
  // A lost answer is retried with the identical request: the server signs it again and spends nothing more.
  const answer = await post<{ admissionSignature: string }>("/api/admissions/upgrade", request, true).catch(() =>
    post<{ admissionSignature: string }>("/api/admissions/upgrade", request, true),
  );
  await admitIdentity(admission, epoch, answer.admissionSignature);
  return true;
}

/** "cancelled": no passkey was used; the offer stays. A failure after the account exists leaves it shown. */
async function adopt(adoption: GuestAdoption): Promise<"done" | "cancelled"> {
  // A second, separate account only if the signer says so; the one here unlocks with its own passkey alone.
  const existing = (await accountInThisBrowser()) && !confirm(t.t("account.createAnother"));
  const created = existing ? undefined : await createAccount();
  const unlocked = created?.unlocked ?? (await unlockOnDevice(data.rpId));
  if (!unlocked) return "cancelled";
  // Shown first: nothing after this point may keep a new account's only recovery code from the signer.
  if (created) {
    byId("recovery-code").textContent = created.recoveryCode;
    byId("recovery-no-prf").classList.toggle("hidden", unlocked.prfWrapped !== false);
    show(byId("recovery-box"));
  }
  const joined = await joinMembersWithCapsule(unlocked, adoption.capsule).catch(() => false);
  // Pressing the button again repeats only this, with the account now on this browser.
  for (const { receipt, expiresAt } of await openGuestReceipts(fromBase64Url(adoption.mailboxKey)))
    if (receipt.status === "received") await adoptGuestReceipt(unlocked, receipt, expiresAt);
  // A new account is signed in: its receipts reach the vault now. Otherwise at its next check-in.
  if (created) await syncReceipts(unlocked).catch(() => undefined);
  status(t.t(joined ? "confirm.guest.account.joined" : "confirm.guest.account.later"), "ok");
  return "done";
}

window.addEventListener(
  "petitions:guest-adopt",
  (event) => {
    const adoption = (event as CustomEvent<GuestAdoption>).detail;
    const button = byId<HTMLButtonElement>("guest-adopt");
    button.addEventListener("click", async () => {
      await withBusy(button, async () => {
        try {
          if ((await adopt(adoption)) === "done") button.classList.add("hidden");
        } catch (error) {
          status(errorMessage(error, t), "error");
        }
      });
    });
  },
  { once: true },
);
