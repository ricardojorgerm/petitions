// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The normalisers run locally. Their output is never hashed, stored or sent. */
import type { NormalizerPlugin } from "@petitions/core/field-model";
import { fieldText, normalizePersonName } from "@petitions/core/region";

/** Names compare as the core's shared name normaliser has them: "Pérez, Lucía" becomes "lucia perez". */
export const personNameNormalizer: NormalizerPlugin = {
  id: "template/person-name",
  version: 1,
  normalize: (value) => normalizePersonName(fieldText(value)),
};

/** "<type>:<number>" with spaces and dashes removed, so equal numbers of different types do not match. */
export const documentNormalizer: NormalizerPlugin = {
  id: "template/document",
  version: 1,
  normalize: (value) =>
    `${typeof value === "object" ? value.type : "doc"}:${fieldText(value)
      .toUpperCase()
      .replace(/[\s\p{Pd}]/gu, "")}`,
};

export const NORMALIZERS: readonly NormalizerPlugin[] = [personNameNormalizer, documentNormalizer];
