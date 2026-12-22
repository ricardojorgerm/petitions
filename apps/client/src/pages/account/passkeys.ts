// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The account's passkeys: names kept in the vault, rename and remove. */
import { byId, element, show, status } from "../../lib/site/dom.ts";
import { removePasskey } from "../../lib/account/index.ts";
import { updateVault } from "../../lib/account/vault.ts";
import {
  data,
  t,
  report,
  unlocked,
  PASSKEY_NAMES,
  type PasskeyNames,
  type AccountInfo,
  type AccountPage,
} from "./context.ts";

export function renderPasskeys(info: AccountInfo, names: PasskeyNames, page: AccountPage): void {
  const list = byId("passkey-list");
  list.replaceChildren(
    ...info.credentials.map((credential, index) => {
      const remove = element("button", { type: "button", class: "link" }, t.t("account.passkeys.remove"));
      remove.addEventListener("click", async () => {
        if (!unlocked || !confirm(t.t("account.passkeys.removeConfirm"))) return;
        try {
          await removePasskey(unlocked, data.rpId, credential.id);
          // The passkey is gone whatever happens to its name: a name left behind belongs to no passkey.
          await updateVault(unlocked, PASSKEY_NAMES, (current = {}) => {
            const { [credential.id]: _removed, ...rest } = current;
            return rest;
          }).catch(() => undefined);
          status(t.t("account.passkeys.removed"), "ok");
          await page.refresh();
        } catch (error) {
          report(error);
        }
      });
      const inputId = `passkey-name-${index}`;
      const nameInput = element("input", { id: inputId, maxlength: "40", value: names[credential.id] ?? "" });
      const save = element("button", { type: "button", class: "secondary" }, t.t("account.passkeys.save"));
      const editor = element(
        "div",
        { class: "hidden" },
        element("label", { for: inputId }, t.t("account.passkeys.nameLabel")),
        element("div", { class: "row" }, nameInput, save),
      );
      const rename = element("button", { type: "button", class: "link" }, t.t("account.passkeys.rename"));
      rename.addEventListener("click", () => {
        show(editor);
        nameInput.focus();
      });
      save.addEventListener("click", async () => {
        if (!unlocked) return;
        const name = nameInput.value.trim().slice(0, 40);
        try {
          await updateVault(unlocked, PASSKEY_NAMES, (current = {}) => ({
            ...current,
            [credential.id]: name,
          }));
          await page.refresh();
        } catch (error) {
          report(error);
        }
      });
      const title = names[credential.id] || t.t("account.passkeys.unnamed");
      const current = credential.id === info.verifiedWithPasskey ? ` · ${t.t("account.passkeys.current")}` : "";
      return element(
        "li",
        {},
        element("strong", {}, title),
        ` ${t.t("account.passkeys.created", { day: t.day(credential.createdDay) })}${current} `,
        element("br"),
        rename,
        info.credentials.length > 1 ? " · " : "",
        info.credentials.length > 1 ? remove : "",
        editor,
      );
    }),
  );
}
