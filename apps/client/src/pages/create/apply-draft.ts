// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { byId, status } from "../../lib/site/dom.ts";
import { drawRecord, fillRecord } from "../../lib/signing/record-form.ts";
import { loadAddressBlock, loadAreaPicker } from "../../lib/site/load-area-picker.ts";
import { addressConfig, areaConfig, type Draft, type FormControl, t, editor } from "./context.ts";
import { renderGoalSteps } from "./goal-animation.ts";
import { signerFields, milestones } from "./document.ts";
import { renderProfileStep } from "./profile.ts";
import { collectDraftFromForm, updateFields, updateUrl, refreshEditorCounters } from "./draft-form.ts";
import { renderThanksTranslations, addTranslation, refreshTranslationLanguages } from "./translations.ts";
import { addSection, addCustomField } from "./sections.ts";

export function applyDraftToEditor(draftValues: Draft): void {
  editor.applying = true;
  editor.draft = draftValues;
  for (const [id, v] of Object.entries({
    title: draftValues.title,
    summary: draftValues.summary,
    recipient: draftValues.recipient,
    "closes-on": draftValues.closesOn,
    locale: draftValues.locale,
    milestones: draftValues.milestones,
    slug: draftValues.slug,
    "thank-you": draftValues.thankYou ?? "",
  }))
    byId<HTMLInputElement>(id).value = v;
  byId<HTMLInputElement>("reopen-allowed").checked = draftValues.reopenAllowed ?? false;
  const guestSignatures = document.getElementById("guest-signatures") as HTMLInputElement | null;
  if (guestSignatures) guestSignatures.checked = draftValues.guestSignatures ?? true;
  byId("sections").replaceChildren();
  for (const section of draftValues.sections.length
    ? draftValues.sections
    : [{ id: crypto.randomUUID(), title: "", body: "" }])
    addSection(section);
  for (const i of document.querySelectorAll<HTMLInputElement>("input[name=field],input[name=required]")) {
    const ids = i.name === "field" ? draftValues.fieldIds : draftValues.requiredIds;
    i.checked = ids.includes(i.value) || (i.value === "electoralLocation" && ids.includes("electoralParish"));
  }
  loadAddressBlock();
  if (addressConfig) addressConfig.value = draftValues.address;
  if (areaConfig) {
    loadAreaPicker();
    areaConfig.value = draftValues.area;
  }
  document.getElementById("custom-fields")?.replaceChildren();
  for (const field of draftValues.customFields) addCustomField(field.label, field.required, field.id);
  byId("translations").replaceChildren();
  for (const [l, text] of Object.entries(draftValues.translations ?? {})) addTranslation(l, text);
  refreshTranslationLanguages();
  renderThanksTranslations(
    Object.fromEntries(
      Object.entries(draftValues.translations ?? {}).map(([language, text]) => [language, text.thankYou ?? ""]),
    ),
  );
  drawRecord(byId("author-fields"), signerFields(draftValues), t, "author");
  fillRecord(signerFields(draftValues), draftValues.authorRecord ?? {}, "author");
  updateFields();
  editor.draft = collectDraftFromForm();
  refreshEditorCounters();
  editor.applying = false;
  updateUrl();
  renderGoalSteps(milestones(collectDraftFromForm()));
  setEditorLocked(!!draftValues.pending);
  if (draftValues.pending) status(t.t("create.publishUnknown"), "warn");
}

/** While a publication is held, nothing it was built from can change; every way out of it unlocks the editor. */
export function setEditorLocked(locked: boolean): void {
  if (addressConfig) addressConfig.inert = locked;
  if (areaConfig) areaConfig.inert = locked;
  for (const el of byId("editor").querySelectorAll<FormControl>(
    'section[data-step="1"] input,section[data-step="1"] textarea,section[data-step="1"] select,section[data-step="2"] input,section[data-step="2"] textarea,section[data-step="3"] input,section[data-step="4"] input,#author-fields input,#author-fields select,#author-fields textarea',
  ))
    el.disabled = locked;
  for (const i of document.querySelectorAll<HTMLInputElement>("input[name=required]"))
    i.disabled = locked || "forced" in i.dataset || !editor.draft!.fieldIds.includes(i.value);
  // The profile form is enabled only while the account has no profile; unlocking must not reopen it.
  renderProfileStep();
}
