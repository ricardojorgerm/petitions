// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signer field forms: read values, validate with the region pack's validators, show per-field status, fill from saved
 * details.
 */
import {
  characterUse,
  fieldKinds,
  validateRecord,
  type FieldDefinition,
  type FieldIssue,
  type FieldValue,
} from "@petitions/core/field-model";
import type { Translator } from "@petitions/core/i18n";
import { region } from "../../region.ts";
import { renderFieldInputs } from "./field-inputs.ts";

function fieldControl(prefix: string, id: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null {
  return document.getElementById(`${prefix}-${id}`) as HTMLInputElement | null;
}

export function readRecord(fields: readonly FieldDefinition[], prefix = "f"): Record<string, FieldValue> {
  const values: Record<string, FieldValue> = {};
  for (const field of fields) {
    if (field.type === "identityDocument") {
      const type = (fieldControl(prefix, `${field.id}-type`)?.value ?? "").trim();
      const number = (fieldControl(prefix, field.id)?.value ?? "").trim();
      const typeName = (fieldControl(prefix, `${field.id}-typeName`)?.value ?? "").trim();
      values[field.id] = typeName ? { type, number, typeName } : { type, number };
    } else if (field.type === "declaration") {
      values[field.id] = (fieldControl(prefix, field.id) as HTMLInputElement | null)?.checked ?? false;
    } else if (field.address) {
      // A line for each box, each trimmed by the block: an empty first or last line stays.
      values[field.id] = fieldControl(prefix, field.id)?.value ?? "";
    } else {
      values[field.id] = (fieldControl(prefix, field.id)?.value ?? (field.area ? "-" : "")).trim();
    }
  }
  return values;
}

export function fillRecord(fields: readonly FieldDefinition[], values: Record<string, unknown>, prefix = "f"): void {
  for (const field of fields) {
    const value = values[field.id];
    if (value === undefined) continue;
    if (field.type === "identityDocument" && typeof value === "object" && value !== null) {
      const documentValue = value as {
        type?: string;
        number?: string;
        typeName?: string;
      };
      const select = fieldControl(prefix, `${field.id}-type`);
      if (select && documentValue.type) {
        select.value = documentValue.type;
        showOtherType(select);
      }
      const number = fieldControl(prefix, field.id);
      if (number) number.value = documentValue.number ?? "";
      const typeName = fieldControl(prefix, `${field.id}-typeName`);
      if (typeName) typeName.value = documentValue.typeName ?? "";
    } else if (field.type === "declaration") {
      const box = fieldControl(prefix, field.id) as HTMLInputElement | null;
      if (box) box.checked = value === true;
    } else {
      const element = fieldControl(prefix, field.id);
      if (element) element.value = String(value);
    }
  }
}

/**
 * Empties every field and the outcome written beside it, so a form opened again shows only what is filled
 * in next. A document type goes back to its first choice, and its "which document?" box follows.
 */
export function clearRecord(fields: readonly FieldDefinition[], prefix = "f"): void {
  for (const field of fields) {
    const ids = field.type === "identityDocument" ? [`${field.id}-type`, field.id, `${field.id}-typeName`] : [field.id];
    for (const id of ids) {
      const control = fieldControl(prefix, id);
      if (!control) continue;
      if (control instanceof HTMLSelectElement) control.selectedIndex = 0;
      else if (control instanceof HTMLInputElement && control.type === "checkbox") control.checked = false;
      else control.value = "";
      control.removeAttribute("aria-invalid");
      if (control instanceof HTMLSelectElement) control.dispatchEvent(new Event("change"));
    }
    const statusElement = document.getElementById(`${prefix}-${field.id}-status`);
    if (statusElement) statusElement.textContent = "";
  }
}

/** Validates and writes the outcome next to each field; returns blocking issues only. */
export function checkRecord(
  fields: readonly FieldDefinition[],
  t: Translator,
  prefix = "f",
  showRequiredErrors = true,
): FieldIssue[] {
  const values = readRecord(fields, prefix);
  const issues = validateRecord(fields, values, region.registry);
  for (const field of fields) {
    const statusElement = document.getElementById(`${prefix}-${field.id}-status`);
    const control = fieldControl(prefix, field.id);
    const fieldIssues = issues.filter((issue) => issue.fieldId === field.id);
    const blocking = fieldIssues.find((issue) => issue.severity === "block");
    const empty = blocking?.errorKey === "field.required";
    const shown = blocking && (showRequiredErrors || !empty);
    if (control) control.setAttribute("aria-invalid", String(Boolean(shown)));
    if (!statusElement) continue;
    const use = characterUse(field.type, values[field.id]!);
    if (shown) {
      statusElement.className = "small field-status error-text";
      statusElement.textContent = t.t(use?.errorKey ?? blocking.errorKey, use);
    } else if (fieldIssues.length > 0 && !blocking) {
      statusElement.className = "small field-status warn-text";
      statusElement.textContent = `⚠ ${t.t(fieldIssues[0]!.errorKey)}`;
    } else if (!blocking && !fieldKinds()[field.type].isEmpty(values[field.id]!) && field.type !== "declaration") {
      statusElement.className = "small field-status ok-text";
      statusElement.textContent = [`✓ ${t.t("field.valid")}`, counter(t, use)].filter(Boolean).join(" · ");
    } else {
      statusElement.textContent = "";
    }
  }
  return issues.filter((issue) => issue.severity === "block");
}

/** Draws the fields' inputs in the browser, as the server's pages do, and wires their document types. */
export function drawRecord(
  container: HTMLElement,
  fields: readonly FieldDefinition[],
  t: Translator,
  prefix: string,
): void {
  renderFieldInputs(container, fields, t, prefix);
  wireDocumentTypes(fields, prefix);
  watchCharacters(container, fields, t, prefix);
}

/** "{count} of {max} characters" from 80% of a value's limit; "" before. */
const counter = (t: Translator, use: ReturnType<typeof characterUse>): string =>
  use && use.count >= use.max * 0.8 ? t.t("create.counter", use) : "";

/** While the signer types, a field's status shows its character counter or the rule it breaks; nothing typed is cut. */
export function watchCharacters(
  form: HTMLElement,
  fields: readonly FieldDefinition[],
  t: Translator,
  prefix = "f",
): void {
  form.addEventListener("input", (event) => {
    const control = event.target as Element;
    // A field's controls are its id, or its id followed by "-" and a part: "f-identityDocument-typeName".
    const field = fields.find((candidate) => `${control.id}-`.startsWith(`${prefix}-${candidate.id}-`));
    const statusElement = field && document.getElementById(`${prefix}-${field.id}-status`);
    if (!statusElement) return;
    const use = characterUse(field.type, readRecord([field], prefix)[field.id]!);
    control.setAttribute("aria-invalid", String(Boolean(use?.errorKey)));
    statusElement.className = `small field-status${use?.errorKey ? " error-text" : ""}`;
    statusElement.textContent = use?.errorKey ? t.t(use.errorKey, use) : counter(t, use);
  });
}

/** Shows the "which document?" box of a document field only for "other valid document". */
function showOtherType(select: HTMLElement & { value: string }): void {
  select
    .closest("fieldset")
    ?.querySelector("[data-other-type]")
    ?.classList.toggle("hidden", select.value !== "other");
}

/** Keeps each document field's "which document?" box following its type. */
export function wireDocumentTypes(fields: readonly FieldDefinition[], prefix = "f"): void {
  for (const field of fields.filter((candidate) => candidate.type === "identityDocument")) {
    const select = fieldControl(prefix, `${field.id}-type`);
    if (!select) continue;
    select.addEventListener("change", () => {
      showOtherType(select);
      select.dispatchEvent(new Event("recordtypechange", { bubbles: true }));
    });
    showOtherType(select);
  }
}
