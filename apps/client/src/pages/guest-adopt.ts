// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An account for a guest signature, on the confirmation page: its own bundle, since most guests never open it. The page
 * hands it, in memory only, the link's mailbox key and capsule (event "petitions:guest-adopt"); nothing of either is
 * stored. One passkey prompt makes a new account, or signs in to one the signer has. It joins the group with the
 * capsule instead of a second email, charged like an admission email; if the day or the mailbox's quota is full it joins
 * at its first email confirmation instead. This mailbox's received receipts then become the account's, so its repeat
 * check and withdrawals cover them; the mailbox's own receipts stay, and other mailboxes' are never opened.
 */
import { MEMBERS_GROUP } from "@petitions/core/constants";
import { fromBase64Url } from "@petitions/crypto";
import { errorMessage, post } from "../lib/site/api.ts";
import {
  accountInThisBrowser,
  createAccount,
  signIn,
  type NewAccount,
  type UnlockedAccount,
} from "../lib/account/index.ts";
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

/** Answers what to say once the account has this mailbox's received signatures. */
async function adopt({ mailboxKey, capsule }: GuestAdoption, created?: NewAccount): Promise<string> {
  const unlocked = created?.unlocked ?? (await signIn(data.rpId));
  // Shown first: nothing after this point may keep a new account's only recovery code from the signer.
  if (created) {
    byId("recovery-code").textContent = created.recoveryCode;
    show(byId("recovery-no-prf"), unlocked.prfWrapped === false);
    show(byId("recovery-box"));
  }
  const joined = await joinMembersWithCapsule(unlocked, capsule).catch(() => false);
  // Pressing a button again after a failure repeats only this.
  for (const { receipt, expiresAt } of await openGuestReceipts(fromBase64Url(mailboxKey)))
    if (receipt.status === "received") await adoptGuestReceipt(unlocked, receipt, expiresAt);
  try {
    await syncReceipts(unlocked);
    // The account keeps the withdrawal code from here on.
    show(byId("guest-code"), false);
  } catch (error) {
    // A new account is ready either way.
    if (!created) throw error;
  }
  return t.t(`confirm.guest.account.${created ? (joined ? "joined" : "later") : "saved"}`);
}

window.addEventListener(
  "petitions:guest-adopt",
  (event) => {
    const adoption = (event as CustomEvent<GuestAdoption>).detail;
    const create = byId<HTMLButtonElement>("guest-adopt");
    const existing = byId<HTMLButtonElement>("guest-adopt-existing");
    const run = (work: () => Promise<string>) =>
      withBusy([create, existing], async () => {
        try {
          status(await work(), "ok");
          show(byId("guest-account-actions"), false);
        } catch (error) {
          status(errorMessage(error, t), "error");
        }
      });
    create.addEventListener("click", async () => {
      // A second, separate account only if the signer says so.
      if ((await accountInThisBrowser()) && !confirm(t.t("account.createAnother"))) return;
      await run(async () => adopt(adoption, await createAccount()));
    });
    existing.addEventListener("click", () => run(() => adopt(adoption)));
  },
  { once: true },
);
