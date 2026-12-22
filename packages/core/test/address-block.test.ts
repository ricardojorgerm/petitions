// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An address block is its region pack's to describe: which parts it has and in what order. Publication checks
 * what a petition asks for against that description; the browser checks a signer's text against the petition.
 */
import { describe, expect, it } from "vitest";
import {
  addressEnforced,
  addressProblem,
  fieldDefinitionSchema,
  MAX_FIELD_OPTIONS,
  addressSelectionsValid,
  createFieldRegistry,
  isCatalogField,
  type AddressPart,
  type FieldDefinition,
  type ValidatorPlugin,
} from "../src/index.ts";

// A made-up country whose addresses are a town, then a postal code: no country part.
const parts: AddressPart[] = [
  { id: "town", labelKey: "zz.town", autocomplete: "address-level2", line: 1 },
  { id: "postcode", labelKey: "zz.postcode", autocomplete: "postal-code", line: 1 },
];
const check: ValidatorPlugin = {
  id: "zz/address",
  version: 1,
  strength: "none",
  severity: "block",
  appliesTo: ["postalAddress"],
  validate: () => ({ valid: true }),
};
const catalogField: FieldDefinition = {
  id: "home",
  type: "postalAddress",
  labelKey: "zz.home",
  required: false,
  validators: [{ id: "zz/address", version: 1 }],
  address: { parts: ["town", "postcode"] },
  reviewRole: "none",
  privacyClass: "contact",
  retention: "until-purge",
};
const registry = { ...createFieldRegistry([check], [], [catalogField]), addressParts: () => parts };
const asking = (address: FieldDefinition["address"], changes: Partial<FieldDefinition> = {}) => [
  { ...catalogField, ...changes, address },
];

describe("what a petition may ask of an address", () => {
  it("asks for the pack's parts, in the pack's order", () => {
    expect(addressSelectionsValid(asking({ parts: ["town", "postcode"] }), registry)).toBe(true);
    expect(addressSelectionsValid(asking({ parts: ["postcode", "town"] }), registry)).toBe(false);
    expect(addressSelectionsValid(asking({ parts: ["town", "country"] }), registry)).toBe(false);
    expect(addressSelectionsValid(asking({ parts: ["town", "town"] }), registry)).toBe(false);
  });

  it("is the catalog's address field, with its checks, and no other field", () => {
    expect(addressSelectionsValid(asking(undefined), registry)).toBe(false);
    expect(addressSelectionsValid(asking({ parts: ["town", "postcode"] }, { validators: [] }), registry)).toBe(false);
    expect(addressSelectionsValid(asking({ parts: ["town", "postcode"] }, { id: "other" }), registry)).toBe(false);
    expect(addressSelectionsValid(asking(undefined, { id: "other", type: "text", validators: [] }), registry)).toBe(
      true,
    );
  });
});

describe("the author's choice of parts", () => {
  it("leaves the field the catalog's own, so a site without custom fields takes it", () => {
    expect(isCatalogField({ ...catalogField, required: true, address: { parts: ["town"] } }, registry)).toBe(true);
    expect(addressSelectionsValid(asking({ parts: ["town"] }), registry)).toBe(true);
    expect(addressSelectionsValid(asking({ parts: ["postcode"] }), registry)).toBe(true);
  });

  it("is of at least one part", () => {
    expect(addressSelectionsValid(asking({ parts: [] }), registry)).toBe(false);
  });
});

describe("the author's restriction of who signs", () => {
  const whole = ["town", "postcode"] as ("town" | "postcode")[];
  it("names towns or the start of the postal code, only of parts asked, and makes the field required", () => {
    expect(addressSelectionsValid(asking({ parts: whole, towns: ["Hill"] }, { required: true }), registry)).toBe(true);
    expect(addressSelectionsValid(asking({ parts: whole, postcodePrefix: "10" }, { required: true }), registry)).toBe(
      true,
    );
    expect(addressSelectionsValid(asking({ parts: whole, towns: ["Hill"] }), registry)).toBe(false);
    expect(
      addressSelectionsValid(asking({ parts: ["town"], postcodePrefix: "10" }, { required: true }), registry),
    ).toBe(false);
    expect(addressSelectionsValid(asking({ parts: ["postcode"], towns: ["Hill"] }, { required: true }), registry)).toBe(
      false,
    );
    // This pack has no country part, so no country can be required.
    expect(addressSelectionsValid(asking({ parts: whole, country: "Zedland" }, { required: true }), registry)).toBe(
      false,
    );
    expect(
      addressSelectionsValid(asking({ parts: whole, towns: ["Hill", "Hill"] }, { required: true }), registry),
    ).toBe(false);
    expect(addressEnforced({ parts: whole })).toBe(false);
    expect(addressEnforced({ parts: whole, postcodePrefix: "10" })).toBe(true);
  });

  it("is refused by the document's schema beyond the limit of choices, or with text that is not one clean line", () => {
    const withAddress = (address: unknown) => fieldDefinitionSchema.safeParse({ ...catalogField, address }).success;
    const towns = Array.from({ length: MAX_FIELD_OPTIONS + 1 }, (_, index) => `Town ${index}`);
    expect(withAddress({ parts: ["town"], towns: towns.slice(1) })).toBe(true);
    expect(withAddress({ parts: ["town"], towns })).toBe(false);
    expect(withAddress({ parts: ["town"], towns: [] })).toBe(false);
    expect(withAddress({ parts: ["town"], towns: ["Hill\nDale"] })).toBe(false);
    expect(withAddress({ parts: ["town"], towns: [" Hill"] })).toBe(false);
    expect(withAddress({ parts: ["country"], country: "" })).toBe(false);
    expect(withAddress({ parts: ["postcode"], postcodePrefix: "12345678901" })).toBe(false);
    // A control character would be refused by the database at publication: the document refuses it first.
    for (const bad of ["Hi\u0000ll", "Hi\u0007ll", "Hi\ud800ll"]) {
      expect(withAddress({ parts: ["country"], country: bad })).toBe(false);
      expect(withAddress({ parts: ["town"], towns: [bad] })).toBe(false);
      expect(withAddress({ parts: ["postcode"], postcodePrefix: bad })).toBe(false);
    }
    expect(withAddress({ parts: ["town", "country"], towns: ["Vila Nova de Foz Côa"], country: "São Tomé" })).toBe(
      true,
    );
  });
});

describe("a signer's address text", () => {
  it("is in the country, one of the towns and under the postal code start the petition requires", () => {
    const parts = ["postcode", "town", "country"] as ("postcode" | "town" | "country")[];
    expect(addressProblem("1000-001\nLisboa\nEspanha", { parts, country: "Portugal" })).toBe("country");
    expect(addressProblem("1000-001\nLisboa\nPortugal", { parts, country: "Portugal" })).toBeUndefined();
    expect(addressProblem("1000-001\nPorto\nPortugal", { parts, towns: ["Lisboa", "Loures"] })).toBe("town");
    expect(addressProblem("1000-001\nLoures\nPortugal", { parts, towns: ["Lisboa", "Loures"] })).toBeUndefined();
    expect(addressProblem("2000-001\nLisboa\nPortugal", { parts, postcodePrefix: "1000" })).toBe("postcode");
    expect(addressProblem("1000-001\nLisboa\nPortugal", { parts, postcodePrefix: "1000" })).toBeUndefined();
    // A wrong part is named even while another is still empty; an address with nothing wrong but a gap is unfinished.
    expect(addressProblem("2000-001\n\nPortugal", { parts, postcodePrefix: "1000" })).toBe("postcode");
    expect(addressProblem("1000-001\n\nPortugal", { parts, postcodePrefix: "1000" })).toBe("incomplete");
  });

  it("has a line for each part asked", () => {
    const address = { parts: ["postcode", "town", "country"] as const };
    const asked = { parts: [...address.parts] };
    expect(addressProblem("1000-001\nLisboa\nPortugal", asked)).toBeUndefined();
    expect(addressProblem("1000-001\n\nPortugal", asked)).toBe("incomplete");
    expect(addressProblem("Lisboa\nPortugal", asked)).toBe("incomplete");
    expect(addressProblem("Rua A, 1000-001 Lisboa", asked)).toBe("incomplete");
  });
});
