// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Each field type needs an explicit value kind. The SDK provides no default. */

/** A validator or normalizer, by id and version: a form names the exact check it was published with. */
export interface PluginReference {
  id: string;
  version: number;
}

type LocalizedText = Record<string, string>;

/** What every form's field has. A consumer adds its own properties and narrows `type`. */
export interface FieldDefinition<Type extends string = string> {
  id: string;
  type: Type;
  labelKey?: string | undefined;
  helpKey?: string | undefined;
  errorKey?: string | undefined;
  /** Custom fields carry their own text instead of locale keys. */
  label?: LocalizedText | undefined;
  help?: LocalizedText | undefined;
  autocomplete?: string | undefined;
  inputmode?: "text" | "numeric" | "email" | "tel" | "decimal" | "none" | undefined;
  required: boolean;
  validators: PluginReference[];
  normalizer?: PluginReference | undefined;
  options?: { value: string; labelKey: string }[] | undefined;
}

export type ValidationOutcome = { valid: true } | { valid: false; errorKey: string };

/** A check of one value. `Field` and `Value` are the consumer's, so a check may read the consumer's own properties. */
export interface ValidatorPlugin<Field extends FieldDefinition = FieldDefinition, Value = unknown> {
  id: string;
  version: number;
  /** How much the check proves: a checksum catches typos, a format only shape. */
  strength: "checksum" | "format" | "none";
  severity: "block" | "warn";
  appliesTo: readonly Field["type"][];
  validate: (value: Value, field: Field) => ValidationOutcome;
}

export interface NormalizerPlugin<Value = unknown> {
  id: string;
  version: number;
  /** For in-browser comparison only; the output is never hashed or sent. */
  normalize: (value: Value) => string;
}

/** What a value of one field type is. */
export interface FieldKind<Field extends FieldDefinition = FieldDefinition, Value = unknown> {
  /** Runs on what a stranger sealed, before anything else reads the value. */
  shape: (value: unknown, field: Field) => "ok" | "malformed" | "too-large";
  isEmpty: (value: Value) => boolean;
  /**
   * Further validators this value brings, beyond the field's own; `undefined` when the value names a variant the
   * field does not have.
   */
  valueValidatorReferences?: (field: Field, value: Value) => PluginReference[] | undefined;
  /** The issue's key when `valueValidatorReferences` finds no variant. */
  variantErrorKey?: string;
  /** Every reference `valueValidatorReferences` could return for this field, for the check before publication. */
  configuredValidatorReferences?: (field: Field) => PluginReference[];
}

/** The lookups validation needs: the checks, normalizers and kinds a form's fields name, as the consumer provides them. */
export interface FieldLookup<Field extends FieldDefinition = FieldDefinition, Value = unknown> {
  validator(reference: PluginReference): ValidatorPlugin<Field, Value> | undefined;
  normalizer(reference: PluginReference): NormalizerPlugin<Value> | undefined;
  kind(type: string): FieldKind<Field, Value> | undefined;
}

/** A consumer's whole registry: the lookups, and the fields it offers a form's author. */
export interface FieldRegistry<Field extends FieldDefinition = FieldDefinition, Value = unknown> extends FieldLookup<
  Field,
  Value
> {
  fieldCatalog(): readonly Field[];
}

export interface FieldIssue {
  fieldId: string;
  errorKey: string;
  severity: "block" | "warn";
}

/** Text: a string of at most `limit` characters; empty when it is only spaces. */
export function textKind(limit: number): FieldKind<FieldDefinition, unknown> {
  return {
    shape: (value) => (typeof value !== "string" ? "malformed" : value.length <= limit ? "ok" : "too-large"),
    isEmpty: (value) => (value as string).trim() === "",
  };
}

/** A yes or no; empty when it is no. */
export const booleanKind: FieldKind<FieldDefinition, unknown> = {
  shape: (value) => (typeof value === "boolean" ? "ok" : "malformed"),
  isEmpty: (value) => value === false,
};

/**
 * The check `reference` names, for a field of `field`'s type: one declared for another type (`appliesTo`) is not
 * this field's, so it is treated as missing.
 */
function validatorFor<Field extends FieldDefinition, Value>(
  registry: FieldLookup<Field, Value>,
  reference: PluginReference,
  field: Field,
): ValidatorPlugin<Field, Value> | undefined {
  const validator = registry.validator(reference);
  return validator?.appliesTo.includes(field.type) ? validator : undefined;
}

/**
 * Before publication: every field's type has a kind, and every check and normalizer a field names exists, each
 * check declared for the field's type.
 */
export function fieldConfigurationIsSupported<Field extends FieldDefinition, Value>(
  fields: readonly Field[],
  registry: FieldLookup<Field, Value>,
): boolean {
  return fields.every((field) => {
    const kind = registry.kind(field.type);
    return (
      kind !== undefined &&
      [...field.validators, ...(kind.configuredValidatorReferences?.(field) ?? [])].every(
        (reference) => validatorFor(registry, reference, field) !== undefined,
      ) &&
      (field.normalizer === undefined || registry.normalizer(field.normalizer) !== undefined)
    );
  });
}

/**
 * Validation of one record against its fields, in the browser that fills or reads it. Each value's shape is
 * checked by its kind first, so emptiness and validators run only on a value of the right shape.
 */
export function validateRecord<Field extends FieldDefinition, Value>(
  fields: readonly Field[],
  values: Readonly<Record<string, Value>>,
  registry: FieldLookup<Field, Value>,
): FieldIssue[] {
  const issues: FieldIssue[] = [];
  for (const field of fields) {
    const flag = (errorKey: string, severity: FieldIssue["severity"] = "block") =>
      issues.push({ fieldId: field.id, errorKey, severity });
    // The record's own property only: an id such as `constructor` names a function every object inherits.
    const value = Object.hasOwn(values, field.id) ? values[field.id] : undefined;
    const kind = registry.kind(field.type);
    if (!kind || (value !== undefined && kind.shape(value, field) !== "ok")) flag("field.malformed");
    else if (value === undefined || kind.isEmpty(value)) {
      if (field.required) flag("field.required");
    } else {
      const brought = kind.valueValidatorReferences ? kind.valueValidatorReferences(field, value) : [];
      if (!brought) flag(kind.variantErrorKey ?? "field.variant");
      else
        for (const reference of [...field.validators, ...brought]) {
          const validator = validatorFor(registry, reference, field);
          const outcome = validator?.validate(value, field);
          if (!validator) flag("field.unknownValidator");
          else if (outcome && !outcome.valid) flag(outcome.errorKey, validator.severity);
        }
    }
  }
  return issues;
}

export type RecordFieldShapeResult =
  { ok: true; fields: Record<string, unknown> } | { ok: false; reason: "malformed" | "too-large" };

/**
 * The shape check of an opened record's fields, which a stranger may have sealed: every key the id of one of the
 * form's fields, no more keys than fields, every value of the shape its field's kind allows (no kind: malformed).
 */
export function checkRecordFieldShapes<Field extends FieldDefinition>(
  fields: readonly Field[],
  values: unknown,
  kind: (type: string) => Pick<FieldKind<Field>, "shape"> | undefined,
): RecordFieldShapeResult {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return { ok: false, reason: "malformed" };
  const byId = new Map(fields.map((field) => [field.id, field]));
  const entries = Object.entries(values as Record<string, unknown>);
  if (entries.length > fields.length) return { ok: false, reason: "too-large" };
  for (const [id, value] of entries) {
    const field = byId.get(id);
    const fieldKind = field && kind(field.type);
    if (!field || !fieldKind) return { ok: false, reason: "malformed" };
    const shape = fieldKind.shape(value, field);
    if (shape !== "ok") return { ok: false, reason: shape };
  }
  return { ok: true, fields: values as Record<string, unknown> };
}
