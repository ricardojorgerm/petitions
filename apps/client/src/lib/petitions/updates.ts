// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Public statements use a distinct bound challenge, never the signer's device history. */
import { lifecycleChallenge } from "@petitions/crypto";
import type { Translator } from "@petitions/core/i18n";
import { isUpdateAction, type PublicUpdate, type UpdateAction } from "@petitions/core/petition-updates";
import { byId, element, show } from "../site/dom.ts";
import { signedPost } from "../account/signed-action.ts";

export function submitUpdateAction(petitionId: string, action: UpdateAction): Promise<unknown> {
  return signedPost(`/api/author/petitions/${petitionId}/updates`, { action }, (nonce) =>
    lifecycleChallenge(petitionId, "petition-update", action, nonce),
  );
}

/** A public update under the page's own heading (`top`), with its removal behind a confirmation box. */
export function updateCard(
  t: Translator,
  update: PublicUpdate,
  top: readonly Node[],
  onRemove: (button: HTMLButtonElement) => void,
): HTMLElement {
  const remove = element("button", { type: "button", class: "secondary" }, t.t("updates.remove"));
  const confirm = element("input", { type: "checkbox" });
  remove.disabled = true;
  confirm.addEventListener("change", () => {
    remove.disabled = !confirm.checked;
  });
  remove.addEventListener("click", () => onRemove(remove));
  return element(
    "article",
    { class: "card" },
    ...top,
    element("p", { class: "update-body" }, update.body),
    element(
      "details",
      {},
      element("summary", {}, t.t("updates.remove")),
      element("label", { class: "check" }, confirm, t.t("updates.removeConfirm")),
      remove,
    ),
  );
}

/**
 * Wires the shared update form (views/author.ts `publicUpdateForm`). `send` runs the signed action from the
 * form's button and says whether the statement is public.
 */
export function wireUpdateForm(
  onInvalid: () => void,
  send: (button: HTMLButtonElement, action: UpdateAction) => Promise<boolean | undefined>,
): void {
  const valueOf = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
  document
    .getElementById("update-type")
    ?.addEventListener("change", () => show(byId("update-outcome-field"), valueOf("update-type") === "outcome"));
  document.getElementById("update-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const action = {
      kind: "publish-update",
      update: {
        type: valueOf("update-type"),
        title: valueOf("update-title").trim(),
        body: valueOf("update-body").trim(),
        outcome: valueOf("update-type") === "outcome" ? valueOf("update-outcome") : null,
        evidenceUrl: valueOf("update-evidence").trim(),
      },
    };
    if (!isUpdateAction(action) || !(document.getElementById("update-public") as HTMLInputElement).checked) {
      onInvalid();
      return;
    }
    void send(byId<HTMLButtonElement>("publish-update"), action).then((done) => {
      if (!done) return;
      byId<HTMLFormElement>("update-form").reset();
      show(byId("update-outcome-field"), false);
    });
  });
}
