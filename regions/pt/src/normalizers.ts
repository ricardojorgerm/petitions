// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Normalisers: pure functions whose output is never hashed, stored or sent.
 */
import type { NormalizerPlugin } from "@petitions/core";
import { fieldText, normalizePersonName } from "@petitions/core/region";
import { compactDocumentNumber } from "./validators.ts";

export { normalizePersonName };

export const personNameNormalizer: NormalizerPlugin = {
  id: "pt/person-name",
  version: 1,
  normalize: (value) => normalizePersonName(fieldText(value)),
};

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * "civil:12345678" for a Cartão de Cidadão or a Bilhete de Identidade, which share the civil number, so the two
 * match on it; "<type>:<number>" for any other type, so equal numbers of different types do not match.
 */
export const documentNormalizer: NormalizerPlugin = {
  id: "pt/document",
  version: 1,
  normalize: (value) => {
    const number = compactDocumentNumber(fieldText(value));
    // A Cartão de Cidadão contains the old BI number as its first 8 digits, so compare CC and BI on those.
    if (typeof value === "object" && value.type === "cc") return `civil:${number.slice(0, 8)}`;
    if (typeof value === "object" && value.type === "bi") {
      return `civil:${number.length === 9 ? number.slice(0, 8) : number.padStart(8, "0")}`;
    }

    return `${typeof value === "object" ? value.type : "doc"}:${number}`;
  },
};

export const emailNormalizer: NormalizerPlugin = {
  id: "pt/email",
  version: 1,
  normalize: (value) => normalizeEmail(fieldText(value)),
};

export const NORMALIZERS: readonly NormalizerPlugin[] = [personNameNormalizer, documentNormalizer, emailNormalizer];
