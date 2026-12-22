// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signer field model. The core knows field types, validators and normalisers only as data and plugins supplied by
 * region packs. Validators and normalisers are pure, browser-only functions: the server never sees signer values, so it
 * only checks that a petition's field snapshot references validators that exist. No zod here, so browser bundles can
 * import this module.
 */
import {
  booleanKind,
  textKind,
  type FieldDefinition as BaseFieldDefinition,
  type FieldKind as BaseFieldKind,
  type FieldRegistry as BaseFieldRegistry,
  type NormalizerPlugin as BaseNormalizerPlugin,
  type PluginReference,
  type ValidatorPlugin as BaseValidatorPlugin,
} from "@petitions/sealed-forms";
import { HEX_256 } from "@petitions/crypto";

export const FIELD_TYPES = [
  "text",
  "personName",
  "date",
  "email",
  "postalAddress",
  "select",
  "country",
  "number",
  "declaration",
  "identityDocument",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const REVIEW_ROLES = ["document", "email", "name", "none"] as const;
export type ReviewRole = (typeof REVIEW_ROLES)[number];

export const PRIVACY_CLASSES = ["identity", "contact", "special", "other"] as const;

export {
  checkRecordFieldShapes,
  fieldConfigurationIsSupported,
  validateRecord,
  type FieldIssue,
  type PluginReference,
  type RecordFieldShapeResult,
  type ValidationOutcome,
} from "@petitions/sealed-forms";

/** What an area field asks for, in one of its region's catalogs (`AreaCatalog`). */
export interface AreaSelection {
  catalog: string;
  /** The level collected: one of the catalog's levels a petition can collect at. */
  level: string;
  /** The one area a signer must be in: a code of a level that can be collected, at or above `level`. */
  requiredAreaCode?: string | undefined;
}

/** One level of an area catalog, from the widest down. */
export interface AreaLevel {
  /** What `AreaSelection.level` names. */
  id: string;
  /** The locale key of the level's name, the pack's own. */
  labelKey: string;
  /** Every code of this level has this many characters. */
  codeLength: number;
  /** A petition can collect at this level, and require one area of it. */
  collect?: boolean;
}

/**
 * A region's administrative area catalog, as its pack describes it: its levels and, by code, the areas' names.
 * Codes nest by prefix: an area's parent is the area of the level above whose code it starts with. The browser
 * has the levels from the page and fetches the names from the site (`/static/build/areas/<id>.json`).
 */
export interface AreaCatalog {
  levels: readonly AreaLevel[];
  areas: Readonly<Record<string, string>>;
  /** The locale key of the hint shown to an author who may require one area. */
  targetKey: string;
}

/** The level a code belongs to, by its length; `undefined` for a code of no level. */
export const areaLevelOf = (levels: readonly AreaLevel[], code: string): AreaLevel | undefined =>
  levels.find((level) => level.codeLength === code.length);

/**
 * Whether `selection` is one the catalog offers: a level that can be collected and, when given, a known code of
 * a level that can be collected, no deeper than that level.
 */
export function areaSelectionOffered(
  catalog: Pick<AreaCatalog, "levels" | "areas">,
  selection: AreaSelection,
): boolean {
  const collected = catalog.levels.findIndex((level) => level.id === selection.level && level.collect);
  if (collected < 0) return false;
  if (selection.requiredAreaCode === undefined) return true;
  const matched = areaLevelOf(catalog.levels, selection.requiredAreaCode);
  return (
    matched !== undefined &&
    matched.collect === true &&
    catalog.levels.indexOf(matched) <= collected &&
    Object.hasOwn(catalog.areas, selection.requiredAreaCode)
  );
}

/** The parts an address block can ask for. A region's pack says which it has, in the order their lines are stored. */
export const ADDRESS_PART_IDS = ["postcode", "town", "country"] as const;
export type AddressPartId = (typeof ADDRESS_PART_IDS)[number];

/** One box of a region's address block, as its pack describes it. */
export interface AddressPart {
  id: AddressPartId;
  labelKey: string;
  autocomplete: string;
  /** Parts with the same number share a line of the form. */
  line: number;
  /** What the box holds to begin with: a block that holds nothing else is empty. */
  default?: string;
  /** What a whole value of this part looks like (a regular expression), to find it again in saved text. */
  pattern?: string;
}

/** How many choices a field may list: a list's options, or the towns an address may be in. */
export const MAX_FIELD_OPTIONS = 100;

/** What a petition document may hold: its sections, its signer fields and its size in bytes. */
export const MAX_SECTIONS = 30;
export const MAX_SIGNER_FIELDS = 20;
export const MAX_DOCUMENT_BYTES = 60_000;

/**
 * What an address field asks for: its text is one line for each part, in the pack's order. The author may
 * restrict who signs: to one country, to the towns listed, or to postal codes that start with a prefix. The
 * signer's browser enforces it; the site never sees an address.
 */
export interface AddressSelection {
  parts: AddressPartId[];
  country?: string | undefined;
  towns?: string[] | undefined;
  postcodePrefix?: string | undefined;
}

/** Whether the address restricts who signs: such a field is required. */
export const addressEnforced = (address: AddressSelection): boolean =>
  (address.country ?? address.towns ?? address.postcodePrefix) !== undefined;

/** The line of `part` in an address text, when the field asks for it and the text has a line for each part. */
export function addressLine(text: string, address: AddressSelection, part: AddressPartId): string | undefined {
  const lines = text.split("\n");
  return lines.length === address.parts.length ? lines[address.parts.indexOf(part)] : undefined;
}

/**
 * Why an address text is not what its field asks for, as the last word of its message's key: a part outside
 * the petition's restriction is named first, then an address with a line missing.
 */
export function addressProblem(
  text: string,
  address: AddressSelection,
): "country" | "town" | "postcode" | "incomplete" | undefined {
  const line = (part: AddressPartId) => addressLine(text, address, part) ?? "";
  if (address.country !== undefined && line("country") && line("country") !== address.country) return "country";
  if (address.towns && line("town") && !address.towns.includes(line("town"))) return "town";
  if (address.postcodePrefix && line("postcode") && !line("postcode").startsWith(address.postcodePrefix))
    return "postcode";
  return address.parts.every((part) => line(part).trim()) ? undefined : "incomplete";
}

/** A petition's field: the form's base, and what a petition adds for its review, its privacy and its retention. */
export interface FieldDefinition extends BaseFieldDefinition<FieldType> {
  reviewRole: ReviewRole;
  recommended?: { reasonKey: string } | undefined;
  privacyClass: (typeof PRIVACY_CLASSES)[number];
  retention: "until-purge";
  /** Each type's name, and its short name for the delivered list's one-line document cell. */
  documentTypes?: { id: string; labelKey: string; shortLabelKey: string; validators: PluginReference[] }[] | undefined;
  area?: AreaSelection | undefined;
  address?: AddressSelection | undefined;
}

/**
 * The app's own fields in a signer record, which the site's pages write and the form never draws. An id starting with
 * `_` is refused for an author's field by the document's schema, so none can claim one; the reader adds them to the
 * fields it checks shapes against. `_signer` names who sealed the record; `_guestWithdrawalTag`, on a guest's record
 * only, is `guestWithdrawalTag(petitionId, w)` in hex; `_version` is the layout of what the app seals, a record's
 * fields and a statement's alike, and a reader opens only the version it knows.
 */
export const RECORD_SIGNER_ID = "_signer";
export const GUEST_WITHDRAWAL_TAG_ID = "_guestWithdrawalTag";
export const SEALED_VERSION_ID = "_version";
export const SEALED_VERSION = 1;
export const SIGNERS = ["member", "guest", "author"] as const;
/** Who signed: a member, the author at publication, or a guest by email. A record and its statement each name one. */
export type Signer = (typeof SIGNERS)[number];
type AppFieldId = typeof RECORD_SIGNER_ID | typeof GUEST_WITHDRAWAL_TAG_ID | typeof SEALED_VERSION_ID;
export const appField = <Id extends AppFieldId>(id: Id): BaseFieldDefinition<Id> => ({
  id,
  type: id,
  required: false,
  validators: [],
});
const isEmpty = (value: unknown) => value === "";
/**
 * The app fields' kinds: a signer named in `SIGNERS`; a tag of exactly 64 lowercase hexadecimal characters; this
 * release's `SEALED_VERSION`. Keyed by the ids' literals, not computed keys, so a bundle that never reads it can drop
 * it.
 */
export const appFieldKinds: Record<AppFieldId, BaseFieldKind> = {
  _signer: {
    shape: (value) => (SIGNERS.some((signer) => signer === value) ? "ok" : "malformed"),
    isEmpty,
  },
  _guestWithdrawalTag: {
    shape: (value) => (typeof value === "string" && HEX_256.test(value) ? "ok" : "malformed"),
    isEmpty,
  },
  _version: {
    shape: (value) => (value === SEALED_VERSION ? "ok" : "malformed"),
    isEmpty,
  },
};

/** Value of an identityDocument field. */
export interface IdentityDocumentValue {
  type: string;
  number: string;
  /** For "other valid document": the signer names the document type. */
  typeName?: string;
  country?: string;
  expiry?: string;
}

export type FieldValue = string | boolean | IdentityDocumentValue;

export type ValidatorPlugin = BaseValidatorPlugin<FieldDefinition, FieldValue>;
export type NormalizerPlugin = BaseNormalizerPlugin<FieldValue>;
export type FieldKind = BaseFieldKind<FieldDefinition, FieldValue>;

/** Region-pack contribution: the FieldRegistry port. */
export interface FieldRegistry extends BaseFieldRegistry<FieldDefinition, FieldValue> {
  areaCatalog?(id: string): AreaCatalog | undefined;
  /** The boxes of the region's address block, in the order their lines are stored. */
  addressParts?(): readonly AddressPart[];
}

/** The most characters a value of each type may hold (a document: its number), for form, reader and list alike. */
export const CHARACTER_LIMITS = {
  /** Fits the long Spanish, Portuguese and Catalan full names of the delivery tests. */
  personName: 100,
  identityDocument: 20,
  text: 100,
  email: 100,
  postalAddress: 200,
  select: 60,
  country: 60,
  number: 20,
  date: 10,
  /** A ticked box prints one mark. */
  declaration: 1,
} as const satisfies Record<FieldType, number>;
/** The other parts of a document: the name of an "other" document, its country, its expiry. */
export const DOCUMENT_DETAIL_LIMIT = 60;

/** A part of a value the signer types: its text, the most characters it may hold and, for some, the ones it may use. */
interface TypedPart {
  text: string;
  max: number;
  allowed?: { pattern: RegExp; errorKey: string };
}

const DOCUMENT_PARTS = new Set(["type", "number", "typeName", "country", "expiry"]);
/** Letters A–Z, digits, spaces and - . /: a no-break space counts as a space, and a hyphen or en dash as -. */
const DOCUMENT_NUMBER = { pattern: /^[A-Za-z0-9 \u00a0./\u2010-\u2013-]*$/u, errorKey: "fields.documentCharacters" };
const disallowed = (part: TypedPart) => part.allowed !== undefined && !part.allowed.pattern.test(part.text);
const fits = (part: TypedPart) => part.text.length <= part.max;

function typedParts(type: FieldType, value: FieldValue): TypedPart[] {
  if (typeof value === "boolean") return [];
  if (typeof value === "string") return [{ text: value, max: CHARACTER_LIMITS[type] }];
  const { number, ...details } = value;
  return [
    { text: number, max: CHARACTER_LIMITS.identityDocument, allowed: DOCUMENT_NUMBER },
    ...Object.values(details).map((text) => ({ text, max: DOCUMENT_DETAIL_LIMIT })),
  ];
}

/** A value's fullest part's length and limit, and the key of the character rule it breaks; `undefined` without text. */
export function characterUse(
  type: FieldType,
  value: FieldValue,
): { count: number; max: number; errorKey?: string } | undefined {
  const parts = typedParts(type, value);
  const broken = parts.find(disallowed);
  if (broken) return { count: broken.text.length, max: broken.max, errorKey: broken.allowed!.errorKey };
  const [fullest] = [...parts].sort((left, right) => right.text.length / right.max - left.text.length / left.max);
  if (!fullest) return undefined;
  return { count: fullest.text.length, max: fullest.max, ...(fits(fullest) ? {} : { errorKey: "fields.tooLong" }) };
}

/** An identity document: every part is text within its limit, the number only of a document number's characters. */
function identityDocumentKind(): FieldKind {
  return {
    shape(value) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return "malformed";
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.some(([key, inner]) => !DOCUMENT_PARTS.has(key) || typeof inner !== "string")) return "malformed";
      const document = value as Record<string, unknown>;
      if (typeof document["type"] !== "string" || typeof document["number"] !== "string") return "malformed";
      const parts = typedParts("identityDocument", value as IdentityDocumentValue);
      if (parts.some(disallowed)) return "malformed";
      return parts.every(fits) ? "ok" : "too-large";
    },
    isEmpty: (value) => (value as IdentityDocumentValue).number.trim() === "",
    valueValidatorReferences: (field, value) =>
      field.documentTypes?.find((candidate) => candidate.id === (value as IdentityDocumentValue).type)?.validators,
    variantErrorKey: "field.documentType",
    configuredValidatorReferences: (field) =>
      (field.documentTypes ?? []).flatMap((documentType) => documentType.validators),
  };
}

/**
 * The petition's kind for each field type: text within its limit (`CHARACTER_LIMITS`) for eight, a yes or no for a
 * declaration, and an identity document of its own.
 */
export function fieldKinds(): Readonly<Record<FieldType, FieldKind>> {
  const text = (type: FieldType): FieldKind => textKind(CHARACTER_LIMITS[type]);
  return {
    text: text("text"),
    personName: text("personName"),
    date: text("date"),
    email: text("email"),
    postalAddress: text("postalAddress"),
    select: text("select"),
    country: text("country"),
    number: text("number"),
    declaration: booleanKind,
    identityDocument: identityDocumentKind(),
  } satisfies Record<FieldType, FieldKind>;
}
