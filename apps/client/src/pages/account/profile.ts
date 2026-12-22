// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { isContact } from "@petitions/core/constants";
import { signalAccount } from "../../lib/account/webauthn.ts";
import { del, put } from "../../lib/site/api.ts";
import { byId, element, hide, show, status } from "../../lib/site/dom.ts";
import { announceOwnProfile } from "../../lib/site/identity-extension.ts";
import { data, t, report, lastAccountInfo, type AccountInfo, type AccountPage } from "./context.ts";

let profile: AccountInfo["profile"] = null;

/** The public profile as visitors see it; the form opens only to create or change it. */
export function renderProfile(next: AccountInfo["profile"]): void {
  profile = next;
  byId<HTMLButtonElement>("profile-edit").disabled = false;
  const view = byId("profile-view");
  if (!next) view.replaceChildren();
  else
    view.replaceChildren(
      element("p", {}, element("strong", {}, next.displayName)),
      ...(next.bio ? [element("p", { class: "profile-bio" }, next.bio)] : []),
      element(
        "p",
        { class: "small" },
        element("a", { href: `/u/${next.handle}` }, `/u/${next.handle}`),
        ...[next.website, next.contact].filter(Boolean).map((value) => ` · ${value}`),
      ),
    );
  if (next) announceOwnProfile(next.handle);
  byId("profile-edit").textContent = t.t(next ? "account.profile.edit" : "account.profile.create");
  hide(byId("profile-form"));
  show(byId("profile-actions"));
}

/** The public profile's form: create, change, cancel or delete. */
export function wireProfile(page: AccountPage): void {
  byId("profile-edit").addEventListener("click", () => {
    byId<HTMLInputElement>("profile-handle").value = profile?.handle ?? "";
    byId<HTMLInputElement>("profile-name").value = profile?.displayName ?? "";
    byId<HTMLInputElement>("profile-website").value = profile?.website ?? "";
    const contact = byId<HTMLInputElement>("profile-contact");
    contact.value = profile?.contact ?? "";
    contact.setCustomValidity("");
    byId<HTMLTextAreaElement>("profile-bio").value = profile?.bio ?? "";
    hide(byId("profile-actions"));
    show(byId("profile-delete"), Boolean(profile));
    show(byId("profile-form"));
    byId("profile-handle").focus();
  });
  byId("profile-cancel").addEventListener("click", () => renderProfile(profile));
  // The contact's error is the last check's; a changed value is checked again when the form is sent.
  byId("profile-contact").addEventListener("input", (event) =>
    (event.currentTarget as HTMLInputElement).setCustomValidity(""),
  );

  byId("profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const contact = byId<HTMLInputElement>("profile-contact");
    contact.value = contact.value.trim();
    contact.setCustomValidity(isContact(contact.value) ? "" : t.t("account.profile.contact.help"));
    const form = byId<HTMLFormElement>("profile-form");
    if (!form.reportValidity()) return;
    try {
      const next = {
        handle: byId<HTMLInputElement>("profile-handle").value.trim(),
        displayName: byId<HTMLInputElement>("profile-name").value.trim(),
        website: byId<HTMLInputElement>("profile-website").value.trim(),
        bio: byId<HTMLTextAreaElement>("profile-bio").value.trim(),
        contact: byId<HTMLInputElement>("profile-contact").value.trim(),
        contactRelay: false,
      };
      await put("/api/account/profile", next);
      await page.refresh(true);
      if (lastAccountInfo?.userHandle && lastAccountInfo.identity?.status !== "verified")
        void signalAccount(data.rpId, lastAccountInfo.userHandle, next.displayName, []);
      status(t.t("account.profile.saved"), "ok");
    } catch (error) {
      report(error);
    }
  });
  byId("profile-delete").addEventListener("click", async () => {
    if (!confirm(t.t("account.profile.deleteConfirm"))) return;
    try {
      await del("/api/account/profile");
      renderProfile(null);
      await page.refresh();
    } catch (error) {
      report(error);
    }
  });
}
