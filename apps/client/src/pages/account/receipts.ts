// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What this account signed, shown only after a fresh passkey assertion on this page. */
import { byId, element, petitionPath, show, status } from "../../lib/site/dom.ts";
import { signIn, unlockOnDevice } from "../../lib/account/index.ts";
import { checkIn, knownReceipts, type Receipt } from "../../lib/signing/state.ts";
import { hasSubmissionInLog } from "../../lib/site/logs.ts";
import { errorMessage } from "../../lib/site/api.ts";
import {
  data,
  t,
  report,
  unlocked,
  hasFreshPasskeyAssertion,
  revealedOnDevice,
  setUnlocked,
  markFresh,
  markRevealedOnDevice,
  type AccountPage,
} from "./context.ts";

/** Never from a cached unlock (the same level as a withdrawal), so an onlooker at a signed-in tab cannot see it. */
export async function renderReceipts(page: AccountPage): Promise<void> {
  const list = byId("receipt-list");
  // A card's one next step sits in its actions row, as in "my petitions"; an empty list is not shown.
  const actions = byId("signatures-actions");
  const only = (action: HTMLElement) => {
    list.replaceChildren();
    show(list, false);
    actions.replaceChildren(action);
  };
  if (!hasFreshPasskeyAssertion) {
    const reveal = element("button", { type: "button", class: "secondary" }, t.t("account.signatures.show"));
    reveal.addEventListener("click", async () => {
      try {
        // Viewing stays on the device when it holds the account; only a device without its own
        // copy signs in to the site, and says so first.
        const local = await unlockOnDevice(data.rpId);
        if (local && local.accountId === unlocked?.accountId) {
          setUnlocked(local);
          markRevealedOnDevice();
        } else {
          status(t.t("account.signatures.signInFirst"), "info");
          const account = await signIn(data.rpId);
          if (account.accountId !== unlocked?.accountId) {
            markFresh();
            await page.showUnlockedAccount(account);
            return;
          }
          setUnlocked(account);
        }
        markFresh();
        await renderReceipts(page);
      } catch (error) {
        report(error);
      }
    });
    only(reveal);
    return;
  }
  // A sign-in is an identified moment, so the check-in may ride on it; an unlock on the device asks nothing.
  const receipts = revealedOnDevice
    ? await knownReceipts(unlocked!)
    : await checkIn(unlocked!, data.identifiedWindowHours);
  await page.showBackup();
  if (receipts.length === 0) {
    only(element("a", { class: "button secondary", href: "/" }, t.t("account.signatures.find")));
    return;
  }
  actions.replaceChildren();
  show(list, true);
  list.replaceChildren(...receipts.map(receiptItem));
}

function receiptItem(receipt: Receipt): HTMLLIElement {
  const verify = element("button", { type: "button", class: "link" }, t.t("account.signatures.verify"));
  const outcome = element("span", { class: "small", "aria-live": "polite" });
  verify.addEventListener("click", async () => {
    // An earlier result never stands for this check.
    outcome.className = "small";
    outcome.textContent = "";
    // Local check: download the whole public log and look for our own H(ciphertext); nobody else can compute it.
    let found: boolean;
    try {
      found = await hasSubmissionInLog(receipt.petitionId, receipt.ciphertextHash);
    } catch (error) {
      // A log that could not be read says nothing about the signature: not "not found".
      outcome.className = "small error-text";
      outcome.textContent = errorMessage(error, t);
      return;
    }
    outcome.className = `small ${found ? "ok-text" : "warn-text"}`;
    outcome.textContent = found ? `✓ ${t.t("account.signatures.verified")}` : t.t("account.signatures.notFound");
  });
  const code = receipt.ciphertextHash.slice(0, 20).replace(/(.{4})(?=.)/g, "$1 ");
  return element(
    "li",
    {},
    element("a", { href: petitionPath(receipt.slug) }, element("strong", {}, receipt.title)),
    element("br"),
    element(
      "span",
      { class: "small muted" },
      `${t.t(receipt.status === "received" ? "account.signatures.signedOn" : `account.signatures.${receipt.status}`, { day: t.day(receipt.day) })} · ${t.t("account.signatures.code", { code })}`,
    ),
    element("br"),
    verify,
    " · ",
    receipt.status === "received"
      ? element("a", { href: petitionPath(receipt.slug, "/retirar") }, t.t("account.signatures.withdraw"))
      : element("a", { href: petitionPath(receipt.slug, "/assinar") }, t.t("account.signatures.continue")),
    " ",
    outcome,
  );
}
