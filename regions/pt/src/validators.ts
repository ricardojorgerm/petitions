// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Portuguese validators, run only in the browser: the site never sees signer values. `checksum` catches typos with
 * check digits and `format` checks only the shape; neither proves the person owns the document.
 */
import type { ValidatorPlugin } from "@petitions/core";
import { addressLine, addressProblem } from "@petitions/core/field-model";
import { fieldText as text } from "@petitions/core/region";
import { DEFAULT_COUNTRY, POSTAL_CODE } from "./address.ts";
import { ELECTORAL_AREA_LEVELS } from "./areas.ts";

const valid = { valid: true } as const;
const invalid = (errorKey: string) => ({ valid: false, errorKey }) as const;

/** Uppercase and remove spaces, dots, slashes and dashes of any kind: "1234 5678 9 zz4" → "123456789ZZ4". */
export function compactDocumentNumber(value: string): string {
  return value.toUpperCase().replace(/[\s.\p{Pd}/]/gu, "");
}

/**
 * Whether `input` passes the check digits of a Cartão de Cidadão number (AMA, "Validação de Número de Documento do
 * Cartão de Cidadão"): 8-digit civil number, check digit, 2-character version, check digit.
 */
export function isValidCartaoCidadao(input: string): boolean {
  const number = compactDocumentNumber(input);
  // No card has the civil number zero, though twelve zeros pass the sum below.
  if (!/^\d{9}[A-Z0-9]{2}\d$/.test(number) || number.startsWith("00000000")) return false;
  let sum = 0;
  let double = false;
  for (let index = number.length - 1; index >= 0; index--) {
    const character = number[index]!;
    let value = /\d/.test(character) ? Number(character) : character.charCodeAt(0) - 55;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

export const cartaoCidadao: ValidatorPlugin = {
  id: "pt/cartao-cidadao",
  version: 1,
  strength: "checksum",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) => (isValidCartaoCidadao(text(value)) ? valid : invalid("pt.validation.cc")),
};

/** Bilhete de Identidade: 5–9 digits (the old card's number, optionally followed by its check digit). */
export const bilheteIdentidade: ValidatorPlugin = {
  id: "pt/bilhete-identidade",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) => (/^\d{5,9}$/.test(compactDocumentNumber(text(value))) ? valid : invalid("pt.validation.bi")),
};

/** Passport number in the ICAO 9303 machine-readable character set, at most 9 characters. */
export const passport: ValidatorPlugin = {
  id: "pt/passport",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) =>
    /^[A-Z0-9<]{5,9}$/.test(compactDocumentNumber(text(value))) ? valid : invalid("pt.validation.passport"),
};

/** Título de residência: 6–12 letters and digits. */
export const residencePermit: ValidatorPlugin = {
  id: "pt/titulo-residencia",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) =>
    /^[A-Z0-9]{6,12}$/.test(compactDocumentNumber(text(value))) ? valid : invalid("pt.validation.residence"),
};

/** "Outro documento válido": any 3–30 letters and digits; the type is named by the signer. */
export const otherDocument: ValidatorPlugin = {
  id: "pt/other-document",
  version: 1,
  strength: "none",
  severity: "block",
  appliesTo: ["identityDocument"],
  validate: (value) => {
    if (typeof value === "object" && !(value.typeName ?? "").trim()) return invalid("pt.validation.otherDocumentType");
    return /^[A-Z0-9]{3,30}$/.test(compactDocumentNumber(text(value))) ? valid : invalid("pt.validation.otherDocument");
  },
};

/** Número de eleitor accepts digits only. */
export const electoralNumber: ValidatorPlugin = {
  id: "pt/electoral-number",
  version: 1,
  strength: "format",
  severity: "warn",
  appliesTo: ["text", "number"],
  validate: (value) =>
    /^\d{1,10}$/.test(compactDocumentNumber(text(value))) ? valid : invalid("pt.validation.electoral"),
};

/** Checks the shape of a parish name without looking up the signer's registration. */
const electoralParish: ValidatorPlugin = {
  id: "pt/electoral-parish",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["text"],
  validate: (value) =>
    typeof value === "string" &&
    value.length <= 300 &&
    /\p{L}/u.test(value) &&
    /^[\p{L}\p{M}\p{N}\p{Zs}\p{Pd}'’.,()]+$/u.test(value)
      ? valid
      : invalid("pt.validation.electoralParish"),
};

const electoralLocation: ValidatorPlugin = {
  id: "pt/electoral-location",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["text"],
  validate: (value, field) => {
    const area = field.area;
    const code = typeof value === "string" ? /^(\d{4}[0-9A-Z]{0,2}) · ./u.exec(value)?.[1] : undefined;
    // A code of exactly the level collected, as this pack's catalog describes it.
    const collected = ELECTORAL_AREA_LEVELS.find((level) => level.id === area?.level);
    if (!area || !collected || code?.length !== collected.codeLength) return invalid("fields.area.incomplete");
    return area.requiredAreaCode && !code.startsWith(area.requiredAreaCode) ? invalid("fields.area.mismatch") : valid;
  },
};

/**
 * Full name: letters of any script, spaces, dashes of any kind (a pasted name carries lookalikes), both apostrophes and
 * dots; a single word only warns.
 */
export const fullName: ValidatorPlugin = {
  id: "pt/full-name",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["personName"],
  validate: (value) => {
    const name = text(value).trim();
    if (name.length < 2 || name.length > 200 || !/^[\p{L}\p{M}\p{Zs}\p{Pd}'’.]+$/u.test(name) || !/\p{L}/u.test(name))
      return invalid("pt.validation.name");
    return valid;
  },
};

/** A single word triggers a warning. Stored settings and lists refer to this validator by its plugin ID. */
export const fullNameHasTwoWords: ValidatorPlugin = {
  id: "pt/full-name-surname",
  version: 1,
  strength: "format",
  severity: "warn",
  appliesTo: ["personName"],
  validate: (value) => (text(value).trim().split(/\s+/).length >= 2 ? valid : invalid("pt.validation.nameSurname")),
};

export const emailAddress: ValidatorPlugin = {
  id: "pt/email",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["email"],
  validate: (value) =>
    /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/.test(text(value).trim()) ? valid : invalid("pt.validation.email"),
};

/** Birth date: a real calendar day, in the past, at most 130 years ago. */
export const birthDate: ValidatorPlugin = {
  id: "pt/birth-date",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["date"],
  validate: (value) => {
    const day = text(value);
    const date = new Date(`${day}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
      return invalid("pt.validation.date");
    }
    const age = (Date.now() - date.getTime()) / (365.25 * 86_400_000);
    return age > 0 && age < 130 ? valid : invalid("pt.validation.birthDate");
  },
};

/**
 * Código postal: NNNN-NNN, or with a space. Only a warning: an address abroad has none. An address block is
 * warned about only when it asks for the code and its country, when asked, is this one.
 */
export const postalCode: ValidatorPlugin = {
  id: "pt/postal-code",
  version: 1,
  strength: "format",
  severity: "warn",
  appliesTo: ["text", "postalAddress"],
  validate: (value, field) => {
    const block = field.address;
    const code = block ? addressLine(text(value), block, "postcode") : text(value);
    const abroad = block && (addressLine(text(value), block, "country") ?? DEFAULT_COUNTRY) !== DEFAULT_COUNTRY;
    return code === undefined || abroad || new RegExp(`\\b${POSTAL_CODE}\\b`, "u").test(code)
      ? valid
      : invalid("pt.validation.postalCode");
  },
};

/** An address block has a line for each part its petition asks for. */
const address: ValidatorPlugin = {
  id: "pt/address",
  version: 1,
  strength: "none",
  severity: "block",
  appliesTo: ["postalAddress"],
  validate: (value, field) => {
    const problem = field.address && addressProblem(text(value), field.address);
    return problem ? invalid(`fields.address.${problem}`) : valid;
  },
};

export const VALIDATORS: readonly ValidatorPlugin[] = [
  cartaoCidadao,
  bilheteIdentidade,
  passport,
  residencePermit,
  otherDocument,
  electoralNumber,
  electoralParish,
  electoralLocation,
  fullName,
  fullNameHasTwoWords,
  emailAddress,
  birthDate,
  postalCode,
  address,
];
