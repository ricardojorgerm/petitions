// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import {
  booleanKind,
  checkRecordFieldShapes,
  fieldConfigurationIsSupported,
  textKind,
  validateRecord,
  type FieldDefinition,
  type FieldKind,
  type FieldLookup,
  type ValidatorPlugin,
} from "../src/index.ts";

type Field = FieldDefinition & { variants?: Record<string, { id: string; version: number }[]> };

const digits: ValidatorPlugin<Field> = {
  id: "digits",
  version: 1,
  strength: "format",
  severity: "warn",
  appliesTo: ["text", "variant", "named"],
  validate: (value) => (/^\d+$/.test(String(value)) ? { valid: true } : { valid: false, errorKey: "field.digits" }),
};
/** A kind with variants, as a consumer would write one: a value names its variant, which brings its checks. */
const variantKind: FieldKind<Field> = {
  shape: (value) => (typeof value === "object" && value !== null ? "ok" : "malformed"),
  isEmpty: (value) => (value as { number: string }).number === "",
  valueValidatorReferences: (field, value) => field.variants?.[(value as { variant: string }).variant],
  configuredValidatorReferences: (field) => Object.values(field.variants ?? {}).flat(),
};
const kinds: Record<string, FieldKind<Field>> = {
  text: textKind(5),
  yes: booleanKind,
  variant: variantKind,
  named: { ...variantKind, variantErrorKey: "field.noSuchVariant" },
};
const registry: FieldLookup<Field> = {
  validator: (reference) => (reference.id === digits.id ? digits : undefined),
  normalizer: (reference) => (reference.id === "lower" ? { id: "lower", version: 1, normalize: String } : undefined),
  kind: (type) => kinds[type],
};
const field = (id: string, type: string, rest: Partial<Field> = {}): Field => ({
  id,
  type,
  required: false,
  validators: [],
  ...rest,
});

describe("kinds", () => {
  it("text is a string within its limit, empty when only spaces", () => {
    const text = textKind(3);
    expect([text.shape("abc", field("a", "text")), text.shape("abcd", field("a", "text"))]).toEqual([
      "ok",
      "too-large",
    ]);
    expect(text.shape(3, field("a", "text"))).toBe("malformed");
    expect([text.isEmpty("  "), text.isEmpty(" a")]).toEqual([true, false]);
  });
  it("a boolean is yes or no, empty when no", () => {
    expect([booleanKind.shape(true, field("a", "yes")), booleanKind.shape("true", field("a", "yes"))]).toEqual([
      "ok",
      "malformed",
    ]);
    expect([booleanKind.isEmpty(false), booleanKind.isEmpty(true)]).toEqual([true, false]);
  });
});

describe("fieldConfigurationIsSupported", () => {
  it("needs a kind for every type, and every check, normalizer and variant check the fields name", () => {
    expect(
      fieldConfigurationIsSupported([field("a", "text", { validators: [{ id: "digits", version: 1 }] })], registry),
    ).toBe(true);
    expect(fieldConfigurationIsSupported([field("a", "unknown")], registry)).toBe(false);
    expect(
      fieldConfigurationIsSupported([field("a", "text", { validators: [{ id: "none", version: 1 }] })], registry),
    ).toBe(false);
    expect(
      fieldConfigurationIsSupported([field("a", "text", { normalizer: { id: "lower", version: 1 } })], registry),
    ).toBe(true);
    expect(
      fieldConfigurationIsSupported([field("a", "text", { normalizer: { id: "upper", version: 1 } })], registry),
    ).toBe(false);
    expect(
      fieldConfigurationIsSupported(
        [field("a", "variant", { variants: { x: [{ id: "none", version: 1 }] } })],
        registry,
      ),
    ).toBe(false);
  });
  it("refuses a check declared for another field type, named by the field or by a variant", () => {
    const digitsRef = [{ id: "digits", version: 1 }];
    expect(fieldConfigurationIsSupported([field("a", "yes", { validators: digitsRef })], registry)).toBe(false);
    const mixed = { ...variantKind };
    const only = { ...registry, kind: (type: string) => (type === "other" ? mixed : kinds[type]) };
    expect(fieldConfigurationIsSupported([field("a", "other", { variants: { x: digitsRef } })], only)).toBe(false);
  });
});

describe("validateRecord", () => {
  it("checks a value's shape first, and refuses a type with no kind", () => {
    expect(validateRecord([field("a", "text")], { a: 7 }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.malformed", severity: "block" },
    ]);
    expect(validateRecord([field("a", "unknown")], {}, registry)).toEqual([
      { fieldId: "a", errorKey: "field.malformed", severity: "block" },
    ]);
  });
  it("asks for a required value that is absent or empty, and passes an optional one", () => {
    const fields = [field("a", "text", { required: true }), field("b", "yes", { required: true }), field("c", "text")];
    expect(validateRecord(fields, { b: false }, registry).map((issue) => issue.fieldId)).toEqual(["a", "b"]);
    expect(validateRecord(fields, { a: "1", b: true, c: " " }, registry)).toEqual([]);
  });
  it("runs the field's checks and its variant's, and says when a check or a variant is unknown", () => {
    const checked = field("a", "text", {
      validators: [
        { id: "digits", version: 1 },
        { id: "gone", version: 1 },
      ],
    });
    expect(validateRecord([checked], { a: "x" }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.digits", severity: "warn" },
      { fieldId: "a", errorKey: "field.unknownValidator", severity: "block" },
    ]);
    const variants = { variants: { x: [{ id: "digits", version: 1 }] } };
    expect(validateRecord([field("a", "variant", variants)], { a: { variant: "x", number: "y" } }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.digits", severity: "warn" },
    ]);
    expect(validateRecord([field("a", "variant", variants)], { a: { variant: "z", number: "1" } }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.variant", severity: "block" },
    ]);
    expect(validateRecord([field("a", "named", variants)], { a: { variant: "z", number: "1" } }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.noSuchVariant", severity: "block" },
    ]);
  });
  it("never runs a check on a field type it was not declared for", () => {
    const checked = field("a", "yes", { validators: [{ id: "digits", version: 1 }] });
    expect(validateRecord([checked], { a: true }, registry)).toEqual([
      { fieldId: "a", errorKey: "field.unknownValidator", severity: "block" },
    ]);
  });
});

describe("checkRecordFieldShapes", () => {
  const fields = [field("a", "text"), field("b", "yes"), field("c", "unknown")];
  it("takes an object of known keys, no more than the fields, each of its kind's shape", () => {
    expect(checkRecordFieldShapes(fields, { a: "abc", b: true }, registry.kind)).toEqual({
      ok: true,
      fields: { a: "abc", b: true },
    });
    for (const values of [null, [], "a"])
      expect(checkRecordFieldShapes(fields, values, registry.kind)).toMatchObject({ ok: false });
    expect(checkRecordFieldShapes(fields, { a: "1", b: true, c: "", d: "" }, registry.kind)).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(checkRecordFieldShapes(fields, { d: "" }, registry.kind)).toEqual({ ok: false, reason: "malformed" });
    expect(checkRecordFieldShapes(fields, { c: "" }, registry.kind)).toEqual({ ok: false, reason: "malformed" });
    expect(checkRecordFieldShapes(fields, { a: "too long" }, registry.kind)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });
});

describe("own properties only (D9)", () => {
  it("reads a value only as the record's own property, never one every object inherits", () => {
    const inheritedNames = ["constructor", "toString", "hasOwnProperty"];
    const fields = inheritedNames.map((id): Field => ({ id, type: "text", required: true, validators: [] }));
    // An empty record has no answer for any of them: each is a required field left empty, not a malformed one.
    expect(validateRecord(fields, {}, registry).map((issue) => [issue.fieldId, issue.errorKey])).toEqual(
      inheritedNames.map((id) => [id, "field.required"]),
    );
    // Given as the record's own values, they are read like any other.
    expect(validateRecord(fields, { constructor: "12", toString: "34", hasOwnProperty: "56" }, registry)).toEqual([]);
  });
});
