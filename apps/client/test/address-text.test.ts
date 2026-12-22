// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** An address block's boxes and its one stored text: what counts as empty, and how saved text fills the boxes again. */
import { describe, expect, it } from "vitest";
import type { AddressPart } from "@petitions/core/field-model";
import { addressBoxes, addressDefaults, addressText, mergeSavedAddress } from "../src/lib/signing/address.ts";

const parts: AddressPart[] = [
  { id: "postcode", labelKey: "postcode", autocomplete: "postal-code", line: 1, pattern: "\\d{4}-\\d{3}" },
  { id: "town", labelKey: "town", autocomplete: "address-level2", line: 1 },
  { id: "country", labelKey: "country", autocomplete: "country-name", line: 2, default: "Portugal" },
];
const all = { parts: parts.map((part) => part.id) };
const defaults = addressDefaults(all, parts);

describe("the boxes as one text", () => {
  it("starts with the region's default country, and holds nothing while only that is there", () => {
    expect(defaults).toEqual(["", "", "Portugal"]);
    expect(addressText(["", "", "Portugal"], defaults)).toBe("");
    expect(addressText(["", " ", ""], defaults)).toBe("");
  });

  it("is one line for each box once anything is filled in, an unfilled box an empty line", () => {
    expect(addressText([" 1000-001 ", "Lisboa", "Portugal"], defaults)).toBe("1000-001\nLisboa\nPortugal");
    expect(addressText(["", "Lisboa", "Portugal"], defaults)).toBe("\nLisboa\nPortugal");
    expect(addressText(["", "", "França"], defaults)).toBe("\n\nFrança");
  });

  it("a required country is there from the start and is written with the rest, or alone when nothing else is asked", () => {
    const required = addressDefaults({ ...all, country: "Espanha" }, parts);
    expect(required).toEqual(["", "", "Espanha"]);
    expect(addressText(["", "", "Espanha"], required)).toBe("");
    expect(addressText(["28001", "Madrid", "Espanha"], required)).toBe("28001\nMadrid\nEspanha");
    const alone = addressDefaults({ parts: ["country"], country: "Espanha" }, parts);
    expect(addressText(["Espanha"], alone)).toBe("Espanha");
  });

  it("a country asked for alone starts empty, so that it is asked", () => {
    expect(addressDefaults({ parts: ["country"] }, parts)).toEqual([""]);
  });
});

describe("saved text back into boxes", () => {
  it("goes by position when it has a line for each box", () => {
    expect(addressBoxes("1000-001\nLisboa\nFrança", all, parts)).toEqual(["1000-001", "Lisboa", "França"]);
    expect(addressBoxes("Lisboa\nEspanha", { parts: ["town", "country"] }, parts)).toEqual(["Lisboa", "Espanha"]);
  });

  it("a whole saved address fills a form that asks for less, each line in its own box", () => {
    expect(addressBoxes("1000-001\nLisboa\nFrança", { parts: ["town", "country"] }, parts)).toEqual([
      "Lisboa",
      "França",
    ]);
    expect(addressBoxes("1000-001\nLisboa\nFrança", { parts: ["postcode"] }, parts)).toEqual(["1000-001"]);
  });

  it("any other text gives the postal code it recognises and the default country, and leaves the rest empty", () => {
    expect(addressBoxes("Rua A 1\n1000-001\nLisboa\nPortugal", all, parts)).toEqual(["1000-001", "", "Portugal"]);
    expect(addressBoxes("", all, parts)).toEqual(["", "", "Portugal"]);
  });

  it("a saved line that breaks the petition's restriction is not filled in", () => {
    const saved = "1000-001\nLisboa\nEspanha";
    expect(addressBoxes(saved, { ...all, towns: ["Porto", "Gaia"] }, parts)).toEqual(["1000-001", "", "Espanha"]);
    expect(addressBoxes(saved, { ...all, towns: ["Porto", "Lisboa"] }, parts)).toEqual([
      "1000-001",
      "Lisboa",
      "Espanha",
    ]);
    expect(addressBoxes(saved, { ...all, postcodePrefix: "4" }, parts)).toEqual(["", "Lisboa", "Espanha"]);
    // A required country is always the one shown.
    expect(addressBoxes(saved, { ...all, country: "Portugal" }, parts)).toEqual(["1000-001", "Lisboa", "Portugal"]);
  });
});

describe("keeping details after signing", () => {
  it("a petition that asks for less changes only the lines it asked for", () => {
    expect(mergeSavedAddress("1000-001\nLisboa\nPortugal", "Porto", ["town"], parts)).toBe("1000-001\nPorto\nPortugal");
    expect(mergeSavedAddress("1000-001\nLisboa\nPortugal", "4000-001\nPorto\nPortugal", all.parts, parts)).toBe(
      "4000-001\nPorto\nPortugal",
    );
  });

  it("an address left empty keeps what was saved, and saves nothing when nothing was", () => {
    // The town of a petition that asks only for the town, cleared: the postal code and country stay.
    expect(mergeSavedAddress("1000-001\nLisboa\nPortugal", "", ["town"], parts)).toBe("1000-001\nLisboa\nPortugal");
    expect(mergeSavedAddress(undefined, "", ["town"], parts)).toBe("");
  });

  it("with nothing saved, the lines not asked for stay empty", () => {
    expect(mergeSavedAddress(undefined, "Porto\nPortugal", ["town", "country"], parts)).toBe("\nPorto\nPortugal");
  });
});
