// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The region-pack contract: what a country contributes (fields and their checks, recipients, legal texts) and
 * the generic pieces every pack builds it from. Concrete packs live under `regions/`; the core knows none of
 * their data. See docs/region-guide.md.
 */
import {
  fieldKinds,
  type FieldDefinition,
  type FieldRegistry,
  type FieldType,
  type FieldValue,
  type NormalizerPlugin,
  type PluginReference,
  type ValidatorPlugin,
} from "./field-model.ts";

/** A suggested recipient in the editor. `form` is the pack's own name for the legal route (for example a petition to parliament). */
export interface RecipientSuggestion {
  id: string;
  name: string;
  form: string;
}

export interface RegionPack {
  id: string;
  version: string;
  /** The default time zone of the site's day (an IANA name); the administrator can change it in Limits. */
  timeZone: string;
  registry: FieldRegistry;
  defaultFieldIds: readonly string[];
  recipients: readonly RecipientSuggestion[];
  suggestedMilestones: readonly number[];
  undertakings: Readonly<Record<string, string>>;
  /** Where the guide shown from the editor is served. */
  guidePath: string;
  /** The guide's Markdown file, in the pack. */
  guideFile: URL;
  /**
   * Official places to petition in this region, shown in General Help ("is this the official petitions
   * site?") and after a removal. Labels by locale; the default locale's label is the fallback.
   */
  officialPetitionLinks: readonly { label: Readonly<Record<string, string>>; url: string }[];
  /**
   * Large webmail providers used here: limited per mailbox only, not by an email domain's share of the
   * day's admissions. Load-bearing: an empty list would cap each of them at the share (50 a
   * day at the default), shutting most new signers out. The administrator can edit it in Limits.
   */
  defaultExemptDomains: readonly string[];
}

function find<T extends { id: string; version: number }>(
  list: readonly T[],
  reference: PluginReference,
): T | undefined {
  return list.find((item) => item.id === reference.id && item.version === reference.version);
}

/** A field registry over a pack's catalog, validators and normalizers, matched by id and version, with the petition's kinds. */
export function createFieldRegistry(
  validators: readonly ValidatorPlugin[],
  normalizers: readonly NormalizerPlugin[],
  catalog: readonly FieldDefinition[] = [],
): FieldRegistry {
  const kinds = fieldKinds();
  return {
    fieldCatalog: () => catalog,
    validator: (reference) => find(validators, reference),
    normalizer: (reference) => find(normalizers, reference),
    kind: (type) => (Object.hasOwn(kinds, type) ? kinds[type as FieldType] : undefined),
  };
}

/** The text a value is checked and compared by: a document's number, or the value itself. */
export const fieldText = (value: FieldValue): string =>
  typeof value === "string" ? value : typeof value === "object" ? value.number : "";

/** A name to compare by: lowercase, accents folded, punctuation removed, words sorted ("Silva, Ana-María" → "ana maria silva"). */
export function normalizePersonName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .sort()
    .join(" ");
}
