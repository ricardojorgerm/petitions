// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Signer field inputs as markup: the server's pages and the browser draw the same. */
import type { FieldDefinition } from "@petitions/core/field-model";
import type { Translator } from "@petitions/core/i18n";
import { fieldHelpText, fieldLabelText } from "./field-label.ts";
import { html, raw, type SafeHtml } from "./safe-html.ts";

const HTML_INPUT_TYPE_BY_FIELD_TYPE: Partial<Record<FieldDefinition["type"], string>> = {
  email: "email",
  date: "date",
};

/**
 * Each field's label, input and status line; a field's control has the id `${prefix}-${field.id}`. A compact form
 * marks only the optional fields.
 */
export function fieldInputs(
  t: Translator,
  fields: readonly FieldDefinition[],
  prefix: string,
  compact = false,
): SafeHtml {
  return html`${fields.map((field) => fieldInput(t, field, prefix, compact))}`;
}

function fieldInput(t: Translator, field: FieldDefinition, prefix: string, compact: boolean): SafeHtml {
  const id = `${prefix}-${field.id}`;
  const required = field.required ? raw("required") : "";
  // A signer's document field needs no hint: its two sub-labels already say what to do.
  const hint = compact && field.type === "identityDocument" ? undefined : fieldHelpText(t, field);
  const requirement = field.required ? (compact ? "" : t.t("fields.required")) : t.t("fields.optional");
  const requirementHint =
    requirement || hint
      ? html`<span class="hint">${requirement}${requirement && hint ? " · " : ""}${hint ?? ""}</span>`
      : "";
  const status = html`<span class="small field-status" id="${id}-status" aria-live="polite"></span>`;
  if (field.area) {
    // The button takes focus until the picker loads; the picker then gives its own description to its selects.
    return html`<fieldset class="field">
      <legend><strong>${fieldLabelText(t, field)}</strong> ${requirementHint}</legend>
      <area-picker
        id="${id}"
        data-catalog="${field.area.catalog}"
        data-level="${field.area.level}"
        data-required-area-code="${field.area.requiredAreaCode ?? ""}"
        aria-describedby="${id}-status"
        ><button type="button" class="secondary" aria-describedby="${id}-status">
          ${t.t("fields.area.choose")}
        </button></area-picker
      >
      ${status}
    </fieldset>`;
  }
  if (field.address) {
    // The boxes are drawn by the page's script (pages/address-block.ts), which the page loads as it opens.
    return html`<fieldset class="field">
      <legend><strong>${fieldLabelText(t, field)}</strong> ${requirementHint}</legend>
      <address-block
        id="${id}"
        data-address="${JSON.stringify(field.address)}"
        aria-describedby="${id}-status"
      ></address-block>
      ${status}
    </fieldset>`;
  }
  if (field.type === "declaration") {
    return html`<label class="check"
        ><input type="checkbox" id="${id}" name="${field.id}" ${required} aria-describedby="${id}-status" /><span
          >${fieldLabelText(t, field)} ${requirementHint}</span
        ></label
      >${status}`;
  }
  if (field.type === "identityDocument") {
    return html`<fieldset class="field">
      <legend><strong>${fieldLabelText(t, field)}</strong> ${requirementHint}</legend>
      <div class="row">
        <div>
          <label class="sub-label" for="${id}-type">${t.t("fields.documentType")}</label>
          <select id="${id}-type" name="${field.id}.type">
            ${(field.documentTypes ?? []).map((type) => html`<option value="${type.id}">${t.t(type.labelKey)}</option>`)}
          </select>
        </div>
        <div>
          <label class="sub-label" for="${id}">${t.t("fields.documentNumber")}</label>
          <input
            id="${id}"
            name="${field.id}.number"
            ${required}
            autocomplete="off"
            spellcheck="false"
            aria-describedby="${id}-status"
          />
        </div>
      </div>
      <div class="hidden" data-other-type>
        <label for="${id}-typeName">${t.t("pt.documents.otherType")}</label>
        <input id="${id}-typeName" name="${field.id}.typeName" />
      </div>
      ${status}
    </fieldset>`;
  }
  if (field.type === "select") {
    return html`<label for="${id}">${fieldLabelText(t, field)} ${requirementHint}</label>
      <select id="${id}" name="${field.id}" ${required} aria-describedby="${id}-status">
        ${(field.options ?? []).map((option) => html`<option value="${option.value}">${t.t(option.labelKey)}</option>`)}</select
      >${status}`;
  }
  const attributes = html`id="${id}" name="${field.id}" ${required}
  ${field.autocomplete ? html`autocomplete="${field.autocomplete}"` : ""}
  ${field.inputmode ? html`inputmode="${field.inputmode}"` : ""} aria-describedby="${id}-status"`;
  return html`<label for="${id}">${fieldLabelText(t, field)} ${requirementHint}</label>
    <input type="${HTML_INPUT_TYPE_BY_FIELD_TYPE[field.type] ?? "text"}" ${attributes} />
    ${status}`;
}
