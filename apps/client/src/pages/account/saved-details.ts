// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Saved details on the account page: a summary, a form to change them, and deletion. */
import type { FieldDefinition } from "@petitions/core/field-model";
import { byId, element, hide, show, status } from "../../lib/site/dom.ts";
import {
  deleteSavedDetails,
  loadSavedDetails,
  SAVED_DETAILS_VIEW,
  savedDetailsCopy,
  savedDetailsOnDevice,
  savedDetailsPending,
  storeSavedDetails,
} from "../../lib/account/vault.ts";
import { checkRecord, clearRecord, drawRecord, fillRecord, readRecord } from "../../lib/signing/record-form.ts";
import { fieldLabelText } from "@petitions/rendering";
import { loadAddressBlock, loadAreaPicker } from "../../lib/site/load-area-picker.ts";
import { data, t, report, unlocked, readAccountDataWithCache } from "./context.ts";

let savedDetails: Record<string, unknown> | null = null;

export async function renderSaved(fromSite = true): Promise<void> {
  // Details kept while signing are the newest, whether or not the site is asked: any other copy would hide them, and
  // saving the form opened on it would drop them. A failed read caches nothing and falls back to the device's copy.
  savedDetails =
    (await savedDetailsPending(unlocked!.accountId)) ??
    (await readAccountDataWithCache(
      SAVED_DETAILS_VIEW,
      () => loadSavedDetails(unlocked!),
      fromSite,
      savedDetailsCopy,
    ).then(
      (copy) => copy.details,
      async () => (await savedDetailsOnDevice(unlocked!.accountId)) ?? null,
    ));
  buildSavedForm();
  // An open form keeps what was typed.
  if (byId("saved-form").classList.contains("hidden")) showSavedSummary();
}

/** A saved value as one line: a document reads as its type and number. */
function savedText(field: FieldDefinition, value: unknown): string {
  if (value && typeof value === "object") {
    const document = value as { type?: string; number?: string; typeName?: string };
    const type = field.documentTypes?.find((option) => option.id === document.type);
    return [document.typeName || (type ? t.t(type.labelKey) : ""), document.number].filter(Boolean).join(" · ");
  }
  return typeof value === "string" ? value : "";
}

/** What is saved, as a list; the form opens only to add or change it. */
function showSavedSummary(): void {
  const rows = data.catalog.flatMap((field) => {
    const text = savedDetails ? savedText(field, savedDetails[field.id]) : "";
    return text ? [element("dt", {}, fieldLabelText(t, field)), element("dd", {}, text)] : [];
  });
  byId("saved-summary").replaceChildren(...rows);
  byId("saved-edit").textContent = t.t(rows.length ? "account.saved.edit" : "account.saved.add");
  show(byId("saved-delete"), rows.length > 0);
  hide(byId("saved-form"));
  show(byId("saved-actions"));
}

function buildSavedForm(): void {
  const form = byId("saved-form");
  if (form.dataset["ready"]) return;
  form.dataset["ready"] = "1";
  // Kept for the signer's own convenience: nothing has to be there, nor an address to be whole (a petition's
  // form asks for that), so the address goes without its check.
  const fields = data.catalog.map((field) => ({
    ...field,
    required: false,
    ...(field.address && { validators: [] }),
  }));
  drawRecord(form, fields, t, "saved");
  const save = element("button", { type: "button" }, t.t("account.saved.save"));
  save.addEventListener("click", async () => {
    if (checkRecord(fields, t, "saved").length > 0) return;
    try {
      const record = readRecord(fields, "saved");
      await storeSavedDetails(unlocked!, record);
      savedDetails = record;
      showSavedSummary();
      status(t.t("account.saved.done"), "ok");
    } catch (error) {
      report(error);
    }
  });
  const cancel = element("button", { type: "button", class: "secondary" }, t.t("account.cancel"));
  cancel.addEventListener("click", showSavedSummary);
  form.append(element("div", { class: "actions" }, save, cancel));
}

/** The saved-details buttons: open the form to change them, or delete them. */
export function wireSavedDetails(): void {
  byId("saved-edit").addEventListener("click", () => {
    loadAreaPicker();
    loadAddressBlock();
    // What was deleted or cancelled earlier does not come back.
    clearRecord(data.catalog, "saved");
    if (savedDetails) fillRecord(data.catalog, savedDetails, "saved");
    hide(byId("saved-actions"));
    show(byId("saved-form"));
    byId("saved-form").querySelector<HTMLElement>("input, select")?.focus();
  });
  byId("saved-delete").addEventListener("click", async () => {
    if (!unlocked || !confirm(t.t("account.saved.deleteConfirm"))) return;
    try {
      await deleteSavedDetails(unlocked);
      savedDetails = null;
      showSavedSummary();
    } catch (error) {
      report(error);
    }
  });
}
