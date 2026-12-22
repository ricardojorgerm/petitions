// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Moving between the editor's steps, with each step's fields checked before going on. */
import { utf8 } from "@petitions/crypto";
import { isContact } from "@petitions/core/constants";
import { MAX_DOCUMENT_BYTES, MAX_FIELD_OPTIONS, MAX_SECTIONS, MAX_SIGNER_FIELDS } from "@petitions/core/field-model";
import { validGoals } from "@petitions/core/goals";
import { byId, element, replaceWithMarkup, show, status, focusSection } from "../../lib/site/dom.ts";
import { addressConfig, areaConfig, sections, t, editor, type FormControl } from "./context.ts";
import { checkSlug } from "./slug.ts";
import { stopGoalAnimation, restartGoalAnimation } from "./goal-animation.ts";
import { signerFields, buildDocument, milestones, previewMarkup } from "./document.ts";
import { ensureProfile } from "./profile.ts";
import { collectDraftFromForm, refreshEditorCounters } from "./draft-form.ts";

/** Checks beyond the browser's own, by the control they are about; each gives the problem to show, or nothing. */
const extraProblems: Record<string, (control: FormControl) => string | undefined> = {
  milestones: () => (validGoals(milestones(collectDraftFromForm())) ? undefined : t.t("create.goals.invalid")),
  "author-contact": (control) => (isContact(control.value) ? undefined : t.t("create.contact.help")),
  // The draft carries more than the document does, so it is held to a little under the document's own limit.
  summary: () =>
    utf8(JSON.stringify(collectDraftFromForm())).length > MAX_DOCUMENT_BYTES - 5_000
      ? t.t("create.tooLong")
      : undefined,
  locale: (control) => (collectDraftFromForm().translations?.[control.value] ? t.t("create.locale.help") : undefined),
};

export function validateThroughStep(through: number): boolean {
  // The area and address settings are the signer form's step, and are fixed once a publication is on its way.
  const settingsOpen = through >= 3 && !editor.draft?.pending;
  if (
    settingsOpen &&
    areaConfig &&
    (areaConfig.invalid || (!areaConfig.value && areaConfig.closest("fieldset")?.querySelector("input:checked")))
  ) {
    status(t.t("fields.area.incomplete"), "error");
    areaConfig.focus();
    return false;
  }
  const addressProblem = settingsOpen && addressConfig?.problem;
  if (addressProblem) {
    status(t.t(addressProblem, { max: MAX_FIELD_OPTIONS }), "error");
    addressConfig?.focus();
    return false;
  }
  const errors: FormControl[] = [];
  for (const control of byId("editor").querySelectorAll<FormControl>(
    "section[data-step] input,section[data-step] textarea,section[data-step] select",
  )) {
    const n = Number(control.closest("[data-step]")?.getAttribute("data-step"));
    if (n > through || control.disabled) continue;
    if (control.id !== "slug" || !byId("slug-status").classList.contains("field-error")) control.setCustomValidity("");
    const problem = extraProblems[control.id]?.(control);
    if (problem) control.setCustomValidity(problem);
    control.setAttribute("aria-invalid", String(!control.checkValidity()));
    if (!control.checkValidity()) errors.push(control);
  }
  if (
    through >= 3 &&
    (!signerFields(collectDraftFromForm()).length || signerFields(collectDraftFromForm()).length > MAX_SIGNER_FIELDS)
  ) {
    status(t.t("create.validation"), "error");
    return false;
  }
  if (!sections().length || sections().length > MAX_SECTIONS) {
    status(t.t("create.validation"), "error");
    return false;
  }
  byId("editor-errors").replaceChildren();
  for (const message of byId("editor").querySelectorAll(".field-error:not(#slug-status)")) message.remove();
  if (errors.length) {
    const list = element("ul");
    const reveal = async (c: FormControl) => {
      await goToEditorStep(Number(c.closest("[data-step]")!.getAttribute("data-step")), false);
      for (let node = c.parentElement; node; node = node.parentElement)
        if (node instanceof HTMLDetailsElement) node.open = true;
      c.focus({ preventScroll: true });
      c.scrollIntoView({ block: "center" });
    };
    for (const [i, c] of errors.entries()) {
      c.id ||= `invalid-${i}`;
      const id = `${c.id}-error`;
      const label = (c.labels?.[0]?.firstChild?.textContent ?? "").trim();
      // Each message names its field, so a list of them never reads as the same line repeated.
      const message = c.validity.valueMissing
        ? label
          ? t.t("create.missing", { label })
          : t.t("field.required")
        : c.validationMessage;
      const helper = element("p", { id, class: "field-error" }, message);
      (c.parentElement?.tagName === "LABEL" ? c.parentElement : c).after(helper);
      c.setAttribute(
        "aria-describedby",
        [...(c.getAttribute("aria-describedby") ?? "").split(" ").filter((v) => v && !v.endsWith("-error")), id].join(
          " ",
        ),
      );
      const link = element(
        "a",
        { href: `#${c.id}` },
        c.validity.valueMissing && label ? message : `${label || c.id}: ${message}`,
      );
      link.addEventListener("click", (e) => {
        e.preventDefault();
        void reveal(c);
      });
      list.append(element("li", {}, link));
    }
    byId("editor-errors").append(element("p", {}, t.t("create.validation")), list);
    void reveal(errors[0]!);
    return false;
  }
  return true;
}

export async function goToEditorStep(next: number, check = true): Promise<void> {
  if (editor.draft?.pending && next < 5) {
    status(t.t("create.publishUnknown"), "warn");
    return;
  }
  const forward = check && next > editor.step;
  if (forward && !validateThroughStep(Math.min(next - 1, 4))) return;
  if (forward && next > 4 && !(await ensureProfile())) return;
  if (forward && next > 2 && !(await checkSlug(true))) {
    await goToEditorStep(2, false);
    focusSection(byId("slug-status"));
    return;
  }
  if (next === 5) {
    const draftValues = collectDraftFromForm();
    const built = await buildDocument(draftValues);
    replaceWithMarkup(byId("review-document"), previewMarkup(draftValues, built));

    const thanks = built.document.translations[editor.previewLanguage]?.thankYou || built.document.thankYou;
    if (thanks)
      byId("review-document").append(
        element("h2", {}, t.t("create.afterSigningPreview")),
        element("p", { class: "author-thanks" }, thanks),
      );
  }
  editor.step = next;
  byId("editor").dataset["currentStep"] = String(editor.step);
  refreshEditorCounters();
  if (editor.draft) {
    editor.draft.editorStep = editor.step;
    historyReplace(editor.draft.petitionId);
  }
  for (const section of byId("editor").querySelectorAll<HTMLElement>("[data-step]"))
    show(section, Number(section.dataset["step"]) === editor.step);
  for (const indicator of byId("editor-steps").querySelectorAll<HTMLElement>("li")) {
    const index = Number(indicator.dataset["stepIndicator"]);
    if (index === editor.step) indicator.setAttribute("aria-current", "step");
    else indicator.removeAttribute("aria-current");
    indicator.classList.toggle("done", index < editor.step);
  }
  if (editor.step === 2) restartGoalAnimation();
  else stopGoalAnimation();
  show(byId("editor-back"), editor.step > 1);
  show(byId("editor-next"), editor.step < 4);
  show(byId("preview"), editor.step === 4);
  // The review has a page of its own; signing (the author's details and commitment) comes on the next one.
  show(byId("to-sign"), editor.step === 5);
  show(byId("publish"), editor.step === 6);
  const heading = byId("editor").querySelector<HTMLElement>(`[data-step="${editor.step}"] h2`);
  if (heading) focusSection(heading, byId("editor-steps"));
}
function historyReplace(id: string): void {
  const url = new URL(location.href);
  url.searchParams.set("draft", id);
  url.searchParams.set("step", String(editor.step));
  window.history.replaceState(null, "", url);
}
