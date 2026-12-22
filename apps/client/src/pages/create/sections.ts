// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The petition's sections (added, moved, removed with undo) and the author's own signer fields. */
import { byId, element, status } from "../../lib/site/dom.ts";
import { sections, t } from "./context.ts";
import { structural, updateFields } from "./draft-form.ts";
import { syncTranslations } from "./translations.ts";

export function addSection(
  section: { id: string; title: string; body: string } = { id: crypto.randomUUID(), title: "", body: "" },
): void {
  const field = (
    byId<HTMLTemplateElement>("section-template").content.cloneNode(true) as DocumentFragment
  ).querySelector<HTMLFieldSetElement>("fieldset")!;
  field.dataset["id"] = section.id || crypto.randomUUID();
  field.querySelector<HTMLInputElement>(".section-title")!.value = section.title;
  field.querySelector<HTMLTextAreaElement>(".section-body")!.value = section.body;
  field.querySelector(".section-remove")!.addEventListener("click", () =>
    structural(() => {
      field.remove();
      syncTranslations();
      updateMoves();
    }, "create.removed.section"),
  );
  // Focus follows the removal to its undo, which only exists once the notice shows.
  field.querySelector(".section-remove")!.addEventListener("click", () => byId("undo").focus());
  field.querySelector(".section-up")!.addEventListener("click", () =>
    structural(() => {
      field.previousElementSibling?.before(field);
      syncTranslations();
      updateMoves();
      focusMovedSection(field);
    }),
  );
  field.querySelector(".section-down")!.addEventListener("click", () =>
    structural(() => {
      field.nextElementSibling?.after(field);
      syncTranslations();
      updateMoves();
      focusMovedSection(field);
    }),
  );
  byId("sections").append(field);
  updateMoves();
}
function focusMovedSection(field: HTMLFieldSetElement): void {
  field.querySelector<HTMLInputElement>(".section-title")?.focus({ preventScroll: true });
  field.scrollIntoView({ block: "start" });
  status(t.t("create.sectionMoved", { position: sections().indexOf(field) + 1, total: sections().length }));
}
function updateMoves(): void {
  const list = sections();
  list.forEach((field, i) => {
    field.querySelector<HTMLButtonElement>(".section-up")!.disabled = i === 0;
    field.querySelector<HTMLButtonElement>(".section-down")!.disabled = i === list.length - 1;
  });
}
export function addCustomField(
  label = "",
  required = false,
  id = `custom${crypto.randomUUID().replaceAll("-", "")}`,
): void {
  const box = document.getElementById("custom-fields");
  if (!box) return;
  const row = element("fieldset", { "data-custom": id });
  row.append(
    element("legend", {}, t.t("create.custom.label")),
    element(
      "label",
      {},
      t.t("create.custom.label"),
      element("input", { type: "text", maxlength: "80", required: "", value: label }),
    ),
    element("p", { class: "hint" }, t.t("create.custom.help")),
    element(
      "label",
      { class: "check" },
      element("input", { type: "checkbox", ...(required ? { checked: "" } : {}) }),
      t.t("create.requiredForSigners"),
    ),
  );
  const remove = element("button", { type: "button", class: "secondary" }, t.t("create.custom.remove"));
  remove.addEventListener("click", () =>
    structural(() => {
      row.remove();
      updateFields();
    }, "create.removed.field"),
  );
  row.append(remove);
  box.append(row);
}
