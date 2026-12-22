// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Reading the form into the draft, and saving the draft: in this browser at once, in the account after a pause. */
import { addressEnforced } from "@petitions/core/field-model";
import { ApiError } from "../../lib/site/api.ts";
import { byId, show } from "../../lib/site/dom.ts";
import { drawRecord, fillRecord, readRecord } from "../../lib/signing/record-form.ts";
import {
  type PetitionText,
  addressConfig,
  areaConfig,
  value,
  sections,
  type Draft,
  data,
  t,
  editor,
} from "./context.ts";
import { signerFields } from "./document.ts";

export function collectDraftFromForm(): Draft {
  const checked = (name: string) =>
    [...document.querySelectorAll<HTMLInputElement>(`input[name=${name}]:checked`)].map((i) => i.value);
  const textSections = sections().map((field) => ({
    id: field.dataset["id"]!,
    title: field.querySelector<HTMLInputElement>(".section-title")!.value.trim(),
    body: field.querySelector<HTMLTextAreaElement>(".section-body")!.value,
  }));
  const translations: Record<string, PetitionText> = {};
  for (const row of byId("translations").querySelectorAll<HTMLElement>("[data-language]")) {
    const language = row.dataset["language"]!;
    translations[language] = {
      thankYou:
        document
          .querySelector<HTMLTextAreaElement>(`#thank-you-translations textarea[data-language="${language}"]`)
          ?.value.trim() ?? "",
      title: row.querySelector<HTMLInputElement>(".translation-title")!.value.trim(),
      summary: row.querySelector<HTMLTextAreaElement>(".translation-summary")!.value.trim(),
      sections: [...row.querySelectorAll<HTMLElement>("[data-section]")].map((part) => ({
        id: part.dataset["section"]!,
        title: part.querySelector<HTMLInputElement>("input")!.value.trim(),
        body: part.querySelector<HTMLTextAreaElement>("textarea")!.value,
      })),
    };
  }
  return {
    ...editor.draft!,
    editorStep: editor.step,
    thankYou: value("thank-you").trim(),
    title: value("title").trim(),
    summary: byId<HTMLTextAreaElement>("summary").value.trim(),
    sections: textSections,
    recipient: value("recipient").trim(),
    closesOn: value("closes-on"),
    locale: value("locale"),
    milestones: value("milestones"),
    adhesionDays: 0,
    reopenAllowed: byId<HTMLInputElement>("reopen-allowed").checked,
    ...(data.guestSignatures ? { guestSignatures: byId<HTMLInputElement>("guest-signatures").checked } : {}),
    fieldIds: checked("field"),
    requiredIds: checked("required").filter((id) => checked("field").includes(id)),
    area: areaConfig?.value,
    address: addressConfig?.value,
    customFields: [...document.querySelectorAll<HTMLElement>("[data-custom]")].map((row) => ({
      id: row.dataset["custom"]!,
      label: row.querySelector<HTMLInputElement>("input[type=text]")!.value.trim(),
      required: row.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked,
    })),
    slug: value("slug").trim(),
    translations,
    authorRecord: { ...editor.draft?.authorRecord, ...readRecord(signerFields(editor.draft!), "author") },
  };
}
/** What a save keeps, without the step the editor shows: moving between steps leaves nothing unsaved. */
const savedContent = (draft: Draft) => JSON.stringify({ ...draft, editorStep: undefined });

export function onDraftFormChanged(): void {
  if (editor.applying || !editor.draft) return;
  offerUndo(null);
  editor.draft = collectDraftFromForm();
  editor.localSaved = false;
  schedule();
  updateUrl();
  refreshEditorCounters();
}
export function schedule(): void {
  clearTimeout(editor.timer);
  editor.savedAt = 0;
  byId("draft-status").textContent = t.t("create.saving");
  editor.timer = setTimeout(() => void persist({ waitFor: "checkpoint" }).catch(() => undefined), 250);
}
/**
 * Publishing sends the form on this page. The account's draft copy is only a backup between devices, so
 * a newer copy there (another tab or device saved since) does not stop it: this tab's copy, including the
 * held publication, is kept in the browser instead, and a successful publication removes the draft anyway.
 */
export async function persistForPublish(): Promise<void> {
  try {
    await persist();
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "blob-conflict")) throw e;
    await persist({ waitFor: "checkpoint" });
  }
}
/**
 * Saves the form's draft. `waitFor: "checkpoint"` returns once this browser's copy is written and syncs in the
 * background; `"sync"` (the author asked) waits for the account's copy too. A failure found either way, a
 * background upload's later one included, shows in the same save state and conflict action.
 */
export async function persist(options: { waitFor: "checkpoint" | "sync" } = { waitFor: "sync" }): Promise<void> {
  const checkpointOnly = options.waitFor === "checkpoint";
  clearTimeout(editor.timer);
  if (!editor.draft || !editor.store) return;
  editor.draft = collectDraftFromForm();
  const current = editor.store,
    snapshot = savedContent(editor.draft);
  const failed = (e: unknown) => {
    if (editor.store !== current) return;
    // The account holds a newer copy that this tab's line of writes never produced.
    const conflicted = e instanceof ApiError && e.code === "blob-conflict";
    byId("draft-status").textContent = t.t(
      conflicted ? "create.conflict" : editor.localSaved ? "create.local" : "create.unsaved",
    );
    show(byId("copy-draft"), conflicted);
  };
  const saving = current.save(
    editor.draft,
    (state) => {
      if (editor.store !== current || savedContent(collectDraftFromForm()) !== snapshot) return;
      editor.localSaved = true;
      editor.savedAt = state === "local" ? 0 : Date.now();
      byId("draft-status").textContent = t.t(state === "local" ? "create.local" : "create.draftSaved");
    },
    { sync: checkpointOnly ? "background" : "immediate", onLateFailure: failed },
  );
  if (checkpointOnly) {
    void saving.catch(failed);
    try {
      await current.localReady();
    } catch (e) {
      failed(e);
      throw e;
    }
    return;
  }
  try {
    await saving;
  } catch (e) {
    failed(e);
    throw e;
  }
}

/** Run a change to the draft's structure; a removal (named by `removedKey`) can be undone until the next edit. */
export function structural(action: () => void, removedKey?: string): void {
  if (editor.draft?.pending) return;
  const before = removedKey && editor.draft ? structuredClone(editor.draft) : null;
  action();
  onDraftFormChanged();
  if (before) offerUndo(before, removedKey);
}
export function offerUndo(before: Draft | null, removedKey?: string): void {
  editor.undoable = before;
  if (removedKey) byId("undo-message").textContent = t.t(removedKey);
  show(byId("undo-notice"), !!before);
}
export function updateFields(): void {
  if (!editor.draft) return;
  const saved = readRecord(signerFields(editor.draft), "author");
  // A petition that asks for one place (a parish, or any parish of one municipality) or accepts only some addresses
  // cannot be signed without that field: the box is checked and locked, and a note saying why follows its settings.
  const forced = new Map<string | undefined, boolean>();
  for (const [config, restricts] of [
    [areaConfig, Boolean(areaConfig?.value?.requiredAreaCode)],
    [addressConfig, Boolean(addressConfig?.value && addressEnforced(addressConfig.value))],
  ] as const) {
    if (!config) continue;
    const fieldId = config.closest("fieldset")?.querySelector<HTMLInputElement>("input[name=field]")?.value;
    forced.set(fieldId, !config.hidden && restricts);
    config.nextElementSibling?.toggleAttribute("hidden", !forced.get(fieldId));
  }
  for (const i of document.querySelectorAll<HTMLInputElement>("input[name=required]")) {
    const selected = document.querySelector<HTMLInputElement>(`input[name=field][value="${i.value}"]`)!.checked;
    i.disabled = !selected;
    if (!selected) i.checked = false;
    if (!forced.has(i.value)) continue;
    if (selected && forced.get(i.value)) {
      i.dataset["forced"] = "";
      i.checked = true;
      i.disabled = true;
    } else if ("forced" in i.dataset) {
      delete i.dataset["forced"];
      i.checked = false;
    }
  }
  const draftValues = collectDraftFromForm();
  const fields = signerFields(draftValues);
  drawRecord(byId("author-fields"), fields, t, "author");
  fillRecord(fields, { ...editor.draft.authorRecord, ...saved }, "author");
  show(
    byId("recommended-warning"),
    data.catalog.some((field) => field.recommended && !draftValues.fieldIds.includes(field.id)),
  );
}
export function updateUrl(): void {
  // The address as people will type it: host and path, no scheme.
  byId("review-url").textContent = `${new URL(data.origin).host}/${value("slug")}`;
}

/** Character counts stay current without building an unseen petition page on every keystroke. */
export function refreshEditorCounters(): void {
  for (const [id, field, max] of [
    ["title-count", "title", 200],
    ["summary-count", "summary", 1000],
  ] as const)
    byId(id).textContent = t.t("create.counter", { count: Array.from(value(field)).length, max });
}
