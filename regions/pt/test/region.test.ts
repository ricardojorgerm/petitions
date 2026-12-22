// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { FieldDefinition } from "@petitions/core";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import {
  addressSelectionsValid,
  areaSelectionsValid,
  parsePetitionDocument,
  validateRecord,
  fieldConfigurationIsSupported,
  PETITION_DOCUMENT_SCHEMA,
} from "@petitions/core";
import {
  FIELD_CATALOG,
  isValidCartaoCidadao,
  normalizePersonName,
  portugal,
  documentNormalizer,
  emailNormalizer,
  birthDate,
  postalCode,
  electoralNumber,
  otherDocument,
  fullName,
  fullNameHasTwoWords,
} from "../src/index.ts";
import { DEFAULT_FIELD_IDS } from "../src/fields.ts";
import { CURRENT_UNDERTAKING_VERSION, UNDERTAKINGS } from "../src/undertaking.ts";

/** Appends the final check digit that makes an 11-character prefix a valid CC number. */
function completeCc(prefix: string): string {
  for (let digit = 0; digit <= 9; digit++) if (isValidCartaoCidadao(prefix + digit)) return prefix + digit;
  throw new Error("no check digit");
}

describe("Cartão de Cidadão check digits", () => {
  it("accepts valid numbers in any spacing and case, rejects wrong check digits", () => {
    const valid = completeCc("123456789ZZ");
    expect(valid).toBe("123456789ZZ1");
    expect(isValidCartaoCidadao("12345678 9 zz1")).toBe(true);
    expect(isValidCartaoCidadao("123456789ZZ2")).toBe(false);
    expect(isValidCartaoCidadao("123456789Z1")).toBe(false);
    expect(isValidCartaoCidadao("A23456789ZZ1")).toBe(false);
  });
  it("detects every single-digit substitution in the digit positions", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^\d{9}[A-Z0-9]{2}$/),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 1, max: 9 }),
        (prefix, position, delta) => {
          const number = completeCc(prefix);
          const changed =
            number.slice(0, position) + ((Number(number[position]) + delta) % 10) + number.slice(position + 1);
          expect(isValidCartaoCidadao(changed)).toBe(false);
        },
      ),
    );
  });
});

describe("validators and normalisers", () => {
  const registry = portugal.registry;
  const emailField: FieldDefinition = {
    id: "email",
    type: "email",
    label: { en: "Email" },
    required: false,
    validators: [{ id: "pt/email", version: 1 }],
    reviewRole: "email",
    privacyClass: "contact",
    retention: "until-purge",
  };
  const byId = (id: string) => [...FIELD_CATALOG, emailField].find((field) => field.id === id)!;

  it("validates records with the catalog", () => {
    const fields = [byId("fullName"), byId("identityDocument"), byId("email")];
    expect(
      validateRecord(
        fields,
        {
          fullName: "Ana Silva",
          identityDocument: { type: "cc", number: "123456789ZZ1" },
          email: "a@b.pt",
        },
        registry,
      ),
    ).toEqual([]);
    expect(
      validateRecord(
        fields,
        {
          fullName: "Ana",
          identityDocument: { type: "cc", number: "123456789ZZ2" },
          email: "nope",
        },
        registry,
      ),
    ).toEqual([
      {
        fieldId: "fullName",
        errorKey: "pt.validation.nameSurname",
        severity: "warn",
      },
      {
        fieldId: "identityDocument",
        errorKey: "pt.validation.cc",
        severity: "block",
      },
      { fieldId: "email", errorKey: "pt.validation.email", severity: "block" },
    ]);
    expect(validateRecord([byId("fullName")], { fullName: "R2-D2" }, registry)[0]?.errorKey).toBe("pt.validation.name");
    const document = byId("identityDocument");
    expect(validateRecord([document], { identityDocument: { type: "bi", number: "1234567" } }, registry)).toEqual([]);
    expect(validateRecord([document], { identityDocument: { type: "passport", number: "P123456" } }, registry)).toEqual(
      [],
    );
    expect(
      validateRecord([document], { identityDocument: { type: "residence", number: "AB12345" } }, registry),
    ).toEqual([]);
    expect(
      validateRecord(
        [document],
        {
          identityDocument: {
            type: "other",
            number: "X1234",
            typeName: "DNI espanhol",
          },
        },
        registry,
      ),
    ).toEqual([]);
    expect(otherDocument.validate({ type: "other", number: "X1234" }, byId("identityDocument"))).toEqual({
      valid: false,
      errorKey: "pt.validation.otherDocumentType",
    });
    expect(otherDocument.validate("X", byId("identityDocument"))).toEqual({
      valid: false,
      errorKey: "pt.validation.otherDocument",
    });
    expect(birthDate.validate("1980-02-30", byId("birthDate")).valid).toBe(false);
    expect(birthDate.validate("1980-02-28", byId("birthDate")).valid).toBe(true);
    expect(birthDate.validate("2999-01-01", byId("birthDate"))).toEqual({
      valid: false,
      errorKey: "pt.validation.birthDate",
    });
    // A petition published with one plain box for the address: the code is looked for anywhere in it.
    const plainBox = { ...byId("postalAddress"), address: undefined };
    expect(postalCode.validate("Rua A, 1000-001 Lisboa", plainBox).valid).toBe(true);
    expect(postalCode.validate("Rua A, 1000 001 Lisboa", plainBox).valid).toBe(true);
    // An address abroad has no such code: the signer is told, and may go on.
    expect(validateRecord([plainBox], { postalAddress: "12 Rue A, Paris" }, registry)).toEqual([
      { fieldId: "postalAddress", errorKey: "pt.validation.postalCode", severity: "warn" },
    ]);
    // No postal region starts with zero.
    expect(postalCode.validate("Rua A, 0000-000 Lisboa", plainBox).valid).toBe(false);
    // Twelve zeros pass the card's sum, and are no card.
    expect(isValidCartaoCidadao("000000000000")).toBe(false);
    // A phone writes the curved apostrophe by itself; a name still needs a letter.
    // A pasted name may carry a space or a dash that looks like the plain one.
    for (const name of ["Maria D’Almeida", "Maria D'Almeida", "Ana-Maria S. Costa", "Ana\u00a0Maria\u2013Costa"])
      expect(fullName.validate(name, byId("fullName")).valid).toBe(true);
    for (const name of ["- -", "..", "' '"]) expect(fullName.validate(name, byId("fullName")).valid).toBe(false);
    expect(electoralNumber.validate("12a", byId("electoralNumber")).valid).toBe(false);
    expect(fullNameHasTwoWords.validate(true, byId("fullName")).valid).toBe(false);
    expect(fieldConfigurationIsSupported(FIELD_CATALOG, registry)).toBe(true);
  });

  it("reads document numbers with any kind of dash", () => {
    const document = byId("identityDocument");
    for (const identityDocument of [
      { type: "cc", number: "12345678\u20139\u2013ZZ1" },
      { type: "bi", number: "1234567\u20119" },
    ])
      expect(validateRecord([document], { identityDocument }, registry)).toEqual([]);
    expect(documentNormalizer.normalize({ type: "passport", number: "P\u2010123456" })).toBe("passport:P123456");
  });

  it("normalises names, documents and emails for comparison", () => {
    expect(normalizePersonName("  Silva, Ana-María  ")).toBe("ana maria silva");
    expect(normalizePersonName("ANA MARIA SILVA")).toBe(normalizePersonName("Silva Ana María"));
    expect(documentNormalizer.normalize({ type: "cc", number: "12345678 9 zz1" })).toBe("civil:12345678");
    expect(documentNormalizer.normalize({ type: "bi", number: "1234567" })).toBe("civil:01234567");
    expect(documentNormalizer.normalize({ type: "bi", number: "012345678" })).toBe("civil:01234567");
    expect(documentNormalizer.normalize({ type: "passport", number: "p-123 456" })).toBe("passport:P123456");
    expect(documentNormalizer.normalize("abc")).toBe("doc:ABC");
    expect(emailNormalizer.normalize(" A@B.PT ")).toBe("a@b.pt");
  });

  it("allows an optional electoral location, with either level of collection and match", () => {
    const field = byId("electoralLocation");
    expect(DEFAULT_FIELD_IDS).not.toContain(field.id);
    const value = (electoralLocation: string) => ({ electoralLocation });
    expect(validateRecord([field], {}, registry)).toEqual([]);
    expect(validateRecord([field], value("-"), registry)[0]?.errorKey).toBe("fields.area.incomplete");

    const municipality = {
      ...field,
      required: true,
      area: { ...field.area!, level: "municipality" as const, requiredAreaCode: "1106" },
    };
    expect(areaSelectionsValid([municipality], registry)).toBe(true);
    expect(validateRecord([municipality], {}, registry)[0]?.errorKey).toBe("field.required");
    expect(validateRecord([municipality], value("1106 · Lisboa"), registry)).toEqual([]);
    expect(validateRecord([municipality], value("110667 · São Vicente (Lisboa)"), registry)[0]?.errorKey).toBe(
      "fields.area.incomplete",
    );

    const parish = { ...municipality, area: { ...municipality.area, level: "parish" as const } };
    expect(areaSelectionsValid([parish], registry)).toBe(true);
    expect(validateRecord([parish], value("110667 · São Vicente (Lisboa)"), registry)).toEqual([]);
    expect(validateRecord([parish], value("110702 · Bucelas (Loures)"), registry)).toEqual([
      { fieldId: field.id, errorKey: "fields.area.mismatch", severity: "block" },
    ]);
    const exact = { ...parish, area: { ...parish.area, requiredAreaCode: "110667" } };
    expect(areaSelectionsValid([exact], registry)).toBe(true);
    expect(validateRecord([exact], value("110601 · Ajuda (Lisboa)"), registry)[0]?.errorKey).toBe(
      "fields.area.mismatch",
    );
    expect(validateRecord([exact], value("110667 · São Vicente (Lisboa)"), registry)).toEqual([]);
  });
});

describe("legal texts, guide and fixtures", () => {
  it("the undertaking TS text matches legal/*.md", () => {
    for (const version of Object.keys(UNDERTAKINGS))
      expect(UNDERTAKINGS[version]).toBe(
        readFileSync(new URL(`../legal/undertaking-${version}.md`, import.meta.url), "utf8"),
      );
  });

  it("keeps the visible summary deadline consistent with every selectable author agreement", () => {
    const deadlines = Object.values(UNDERTAKINGS).map(
      (text) => text.match(/no máximo (\d+) dias depois da entrega/)?.[1],
    );
    const current = UNDERTAKINGS[CURRENT_UNDERTAKING_VERSION]!.match(/no máximo (\d+) dias depois da entrega/)?.[1];
    expect(current).toBeDefined();
    for (const deadline of deadlines) expect(deadline).toBe(current);
    for (const locale of ["pt-PT", "mwl", "en"]) {
      const messages = JSON.parse(
        readFileSync(new URL(`../../../locales/${locale}.json`, import.meta.url), "utf8"),
      ) as Record<string, string>;
      expect(messages["create.undertaking.summary"]!.match(/\b(\d+) (?:dias|dies|days)\b/)?.[1]).toBe(current);
    }
  });

  it("every PT legal form fixture can be expressed as a valid petition document", () => {
    const directory = new URL("../fixtures/", import.meta.url);
    const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
    expect(files.sort()).toEqual([
      "ar-petition.json",
      "authority-petition.json",
      "citizens-initiative.json",
      "informal.json",
    ]);
    for (const file of files) {
      const fixture = JSON.parse(readFileSync(new URL(file, directory), "utf8")) as {
        draft: { fieldIds: string[]; [key: string]: unknown };
        requiredFieldIds: string[];
      };
      const { fieldIds, ...draft } = fixture.draft;
      const signerFields = fieldIds.map((id) => ({
        ...FIELD_CATALOG.find((field) => field.id === id)!,
        required: fixture.requiredFieldIds.includes(id),
      }));
      const document = {
        schema: PETITION_DOCUMENT_SCHEMA,
        authorDetails: { name: "Autora", description: "", contactCommitment: "ab".repeat(32) },
        reopenAllowed: false,
        petitionId: crypto.randomUUID(),
        ...draft,
        translations: {},
        eligibleGroup: "members",
        signerFields,
        petitionPublicKey: "A".repeat(43),
        author: {
          accountId: "A".repeat(43),
          credentialId: "A".repeat(22),
          credentialPublicKey: "A".repeat(100),
        },
        undertaking: { version: "pt-1", textHash: "0".repeat(64) },
        regionPack: { id: "pt", version: portugal.version },
      };
      expect([file, parsePetitionDocument(document) !== undefined]).toEqual([file, true]);
      expect(fieldConfigurationIsSupported(signerFields, portugal.registry)).toBe(true);
    }
  });
});

describe("the address block", () => {
  const field = FIELD_CATALOG.find((candidate) => candidate.id === "postalAddress")!;
  const issues = (postalAddress: string, asked = field) =>
    validateRecord([asked], { postalAddress }, portugal.registry).map((issue) => [issue.errorKey, issue.severity]);

  it("asks for a postal code, a town and a country, and never for a street", () => {
    expect(field.address?.parts).toEqual(["postcode", "town", "country"]);
    expect(addressSelectionsValid([field], portugal.registry)).toBe(true);
    expect(portugal.registry.addressParts?.().map((part) => [part.id, part.line, part.default])).toEqual([
      ["postcode", 1, undefined],
      ["town", 1, undefined],
      ["country", 2, "Portugal"],
    ]);
  });

  it("warns about a missing Portuguese postal code only when the country is Portugal", () => {
    expect(issues("75001\nLisboa\nPortugal")).toEqual([["pt.validation.postalCode", "warn"]]);
    expect(issues("75001\nParis\nFrança")).toEqual([]);
    // No country asked: the address is taken to be in Portugal. No code asked: nothing to warn about.
    const without = (part: string) => ({
      ...field,
      address: { parts: field.address!.parts.filter((id) => id !== part) },
    });
    expect(issues("75001\nLisboa", without("country"))).toEqual([["pt.validation.postalCode", "warn"]]);
    expect(issues("Lisboa\nPortugal", without("postcode"))).toEqual([]);
  });
});
