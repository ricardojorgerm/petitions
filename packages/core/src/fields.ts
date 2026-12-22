// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * zod schema for signer field definitions (server-side validation of D).
 * The model, types and browser validation live in field-model.ts.
 */
import { z } from "zod";
import { canonicalize } from "@petitions/crypto";
import { multiLine, singleLine } from "./schemas.ts";
import {
  ADDRESS_PART_IDS,
  FIELD_TYPES,
  MAX_FIELD_OPTIONS,
  PRIVACY_CLASSES,
  REVIEW_ROLES,
  addressEnforced,
  areaSelectionOffered,
  type FieldDefinition as ModelFieldDefinition,
  type FieldRegistry,
} from "./field-model.ts";

export * from "./field-model.ts";

const pluginReference = z.object({
  id: z.string().regex(/^[a-z0-9-]+(\/[a-z0-9-]+)*$/),
  version: z.number().int().min(1),
});

const localizedText = z.record(singleLine.min(2).max(10), multiLine.min(1).max(500));

/** One line of an address as a signer's box holds it: no line break, no space at either end. */
const addressText = (max: number) => singleLine.max(max).regex(/^\S(.*\S)?$/u);

export const fieldDefinitionSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/),
    type: z.enum(FIELD_TYPES),
    labelKey: singleLine.max(100).optional(),
    helpKey: singleLine.max(100).optional(),
    errorKey: singleLine.max(100).optional(),
    /** Custom fields carry their own text instead of locale keys. */
    label: localizedText.optional(),
    help: localizedText.optional(),
    autocomplete: singleLine.max(60).optional(),
    inputmode: z.enum(["text", "numeric", "email", "tel", "decimal", "none"]).optional(),
    required: z.boolean(),
    validators: z.array(pluginReference).max(8),
    normalizer: pluginReference.optional(),
    reviewRole: z.enum(REVIEW_ROLES),
    recommended: z.object({ reasonKey: singleLine.max(100) }).optional(),
    privacyClass: z.enum(PRIVACY_CLASSES),
    retention: z.enum(["until-purge"]),
    options: z
      .array(z.object({ value: singleLine.max(60), labelKey: singleLine.max(100) }))
      .max(MAX_FIELD_OPTIONS)
      .optional(),
    documentTypes: z
      .array(
        z.object({
          id: singleLine.max(40),
          labelKey: singleLine.max(100),
          shortLabelKey: singleLine.max(100),
          validators: z.array(pluginReference).max(4),
        }),
      )
      .max(20)
      .optional(),
    area: z
      .object({
        catalog: z.string().regex(/^[a-z0-9-]{1,60}$/),
        level: z.string().regex(/^[a-z][a-zA-Z0-9-]{0,39}$/),
        requiredAreaCode: z
          .string()
          .regex(/^[0-9A-Za-z]{1,20}$/)
          .optional(),
      })
      .optional(),
    address: z
      .object({
        parts: z.array(z.enum(ADDRESS_PART_IDS)).min(1).max(ADDRESS_PART_IDS.length),
        country: addressText(60).optional(),
        towns: z.array(addressText(60)).min(1).max(MAX_FIELD_OPTIONS).optional(),
        postcodePrefix: addressText(10).optional(),
      })
      .optional(),
  })
  .refine((field) => field.labelKey !== undefined || field.label !== undefined, { message: "field needs a label" });

/** `true` when each of two types is assignable to the other. */
type Equivalent<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// The schema and the hand-written interface must describe the same shape: this line compiles only while they do.
true satisfies Equivalent<z.infer<typeof fieldDefinitionSchema>, ModelFieldDefinition>;

/**
 * Whether a field is the region's catalog field of that id, as the editor lets an author use it: everything as the
 * catalog has it except whether it is required and, for an area or address field, what of it the petition asks for
 * (`areaSelectionsValid`, `addressSelectionsValid`). One changed in what it asks or how it is kept is a custom field
 * whatever it is called.
 */
export function isCatalogField(field: ModelFieldDefinition, registry: FieldRegistry): boolean {
  const expected = registry.fieldCatalog().find((candidate) => candidate.id === field.id);
  if (!expected) return false;
  const { required: _required, area: _area, address: _address, ...chosen } = field;
  const { required: _catalogRequired, area: _catalogArea, address: _catalogAddress, ...catalog } = expected;
  return canonicalize(chosen) === canonicalize(catalog);
}

/** Validate the public configuration; the server never sees a signer's choice. */
export function areaSelectionsValid(fields: readonly ModelFieldDefinition[], registry: FieldRegistry): boolean {
  const configured = registry.fieldCatalog().filter((field) => field.area);
  return fields.every((field) => {
    const expected = configured.find((candidate) => candidate.id === field.id);
    const area = field.area;
    if (!area) return !expected;
    if (
      !expected ||
      area.catalog !== expected.area?.catalog ||
      field.type !== expected.type ||
      !expected.validators.every((rule) =>
        field.validators.some((ref) => ref.id === rule.id && ref.version === rule.version),
      )
    )
      return false;
    // The levels and codes are the pack's (`AreaCatalog`); a petition requiring one area must ask for it.
    const catalog = registry.areaCatalog?.(area.catalog);
    if (!catalog || !areaSelectionOffered(catalog, area)) return false;
    return area.requiredAreaCode === undefined || field.required;
  });
}

/**
 * The same for an address block: the catalog's field and its checks, asking for at least one of the parts the
 * pack has, in its order. The server checks only this public configuration: it never sees a signer's address.
 */
export function addressSelectionsValid(fields: readonly ModelFieldDefinition[], registry: FieldRegistry): boolean {
  const configured = registry.fieldCatalog().filter((field) => field.address);
  const offered = registry.addressParts?.().map((part) => part.id) ?? [];
  return fields.every((field) => {
    const expected = configured.find((candidate) => candidate.id === field.id);
    const address = field.address;
    if (!address) return !expected;
    return (
      expected !== undefined &&
      field.type === expected.type &&
      expected.validators.every((rule) =>
        field.validators.some((ref) => ref.id === rule.id && ref.version === rule.version),
      ) &&
      address.parts.length > 0 &&
      canonicalize(address.parts) === canonicalize(offered.filter((part) => address.parts.includes(part))) &&
      // A restriction is on a part asked for, lists no town twice, and makes the field required.
      (address.country === undefined || address.parts.includes("country")) &&
      (address.towns === undefined ||
        (address.parts.includes("town") && new Set(address.towns).size === address.towns.length)) &&
      (address.postcodePrefix === undefined || address.parts.includes("postcode")) &&
      (!addressEnforced(address) || field.required)
    );
  });
}
