// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The author's petitions on the account page, each with its integrity check and moderation notice. */
import { fromBase64Url } from "@petitions/crypto";
import { keysMatch } from "@petitions/crypto/open";
import { byId, element, petitionPath, show } from "../../lib/site/dom.ts";
import { PublicationNotLogged, verifyPublishedPetition } from "../../lib/signing/petition-check.ts";
import { rememberAuthored } from "../../lib/account/authored.ts";
import { t, unlocked, type AccountInfo } from "./context.ts";
import { moderationNotice } from "./moderation.ts";

export async function renderPetitions(petitions: AccountInfo["petitions"], fromSite = true): Promise<void> {
  if (fromSite) rememberAuthored(petitions.map((petition) => petition.id));
  const list = byId("petition-list");
  show(list, petitions.length > 0);
  if (petitions.length === 0) {
    list.replaceChildren();
    return;
  }
  list.replaceChildren(
    ...petitions.map((petition) => {
      const integrity = element("span", {
        class: "small",
        "aria-live": "polite",
      });
      void (async () => {
        if (petition.moderation?.hidden || petition.moderation?.removedOn) {
          integrity.textContent = t.t("account.petitions.unavailable");
          return;
        }
        const verified = await verifyPublishedPetition(petition.slug).catch((error: unknown) =>
          error instanceof PublicationNotLogged ? ("not-logged" as const) : null,
        );
        // The check did not run (no network, a busy site): nothing is said about the text.
        if (verified === null) return;
        // This copy of the public log is older than the publication: checked once the log shows it.
        if (verified === "not-logged") {
          integrity.className = "small";
          integrity.textContent = t.t("account.petitions.notLoggedYet");
          return;
        }
        const key = unlocked?.keyring.petitionKeys[petition.id];
        // Without the petition's key on this device the text is checked against nothing: never "intact".
        if (verified && !key) {
          integrity.className = "small";
          integrity.textContent = t.t("account.petitions.notChecked");
          return;
        }
        const intact = verified && (await keysMatch(fromBase64Url(key!), verified.petitionPublicKey));
        integrity.className = `small ${intact ? "ok-text" : "error-text"}`;
        integrity.textContent = intact ? `✓ ${t.t("account.petitions.intact")}` : t.t("account.petitions.notIntact");
      })();
      const item = element(
        "li",
        {},
        // A petition the site removed has no title left: its address stands in.
        element(
          "a",
          { href: petitionPath(petition.slug) },
          element("strong", {}, petition.title || `/${petition.slug}`),
        ),
        element("br"),
        element("a", { href: `/autor/${petition.id}/lista` }, t.t("account.petitions.list")),
        " · ",
        element("a", { href: `/autor/${petition.id}/gerir` }, t.t("account.petitions.manage")),
        element("br"),
        integrity,
      );
      void moderationNotice(petition.id, fromSite).then((notice) => notice && item.append(notice));
      return item;
    }),
  );
}
