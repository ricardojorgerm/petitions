// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A field's label and help in the reader's language, for any place that names a field: the forms, a list's columns. */
import type { FieldDefinition } from "@petitions/core/field-model";
import type { Translator } from "@petitions/core/i18n";

/** A catalog field's translated label, or a custom field's own text in this language (else its first). */
export function fieldLabelText(t: Translator, field: FieldDefinition): string {
  if (field.labelKey) return t.t(field.labelKey);
  return field.label?.[t.locale] ?? Object.values(field.label ?? {})[0] ?? field.id;
}

/** A catalog field's translated help, or a custom field's own (in this language, else its first). */
export function fieldHelpText(t: Translator, field: FieldDefinition): string | undefined {
  if (field.helpKey) return t.t(field.helpKey);
  return field.help?.[t.locale] ?? Object.values(field.help ?? {})[0];
}
