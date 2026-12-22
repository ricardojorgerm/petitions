// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The template's two example validators: a Spanish DNI or NIE, and a Brazilian CPF. */
import type { ValidatorPlugin } from "@petitions/core/field-model";
import { fieldText as text } from "@petitions/core/region";

const DNI_LETTERS = "TRWAGMYFPDXBNJZSQVHLCKE";

export function isValidSpanishDni(input: string): boolean {
  const value = input.toUpperCase().replace(/[\s\p{Pd}]/gu, "");
  const match = /^([XYZ]|\d)(\d{7})([A-Z])$/.exec(value);
  if (!match) return false;
  const lead = match[1]!;
  const digits = (/\d/.test(lead) ? lead : String("XYZ".indexOf(lead))) + match[2]!;
  return DNI_LETTERS[Number(digits) % 23] === match[3];
}

export function isValidBrazilianCpf(input: string): boolean {
  const digits = input.replace(/\D/g, "");
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  const check = (length: number): number => {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += Number(digits[index]) * (length + 1 - index);
    return ((sum * 10) % 11) % 10;
  };
  return check(9) === Number(digits[9]) && check(10) === Number(digits[10]);
}

export const spanishDni: ValidatorPlugin = {
  id: "es/dni",
  version: 1,
  strength: "checksum",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) =>
    isValidSpanishDni(text(value)) ? { valid: true } : { valid: false, errorKey: "es.validation.dni" },
};

export const brazilianCpf: ValidatorPlugin = {
  id: "br/cpf",
  version: 1,
  strength: "checksum",
  severity: "block",
  appliesTo: ["identityDocument", "text"],
  validate: (value) =>
    isValidBrazilianCpf(text(value)) ? { valid: true } : { valid: false, errorKey: "br.validation.cpf" },
};

export const VALIDATORS: readonly ValidatorPlugin[] = [spanishDni, brazilianCpf];
