// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An area catalog is its region pack's to describe: how many levels, how long each level's codes are, and which
 * a petition collects. Publication checks a petition's area against that description, never against Portugal's.
 */
import { describe, expect, it } from "vitest";
import {
  areaLevelOf,
  areaSelectionsValid,
  createFieldRegistry,
  type AreaCatalog,
  type FieldDefinition,
  type ValidatorPlugin,
} from "../src/index.ts";

// A made-up country: states (2 characters), counties (5), and no third level; a petition collects counties.
const catalog: AreaCatalog = {
  levels: [
    { id: "state", labelKey: "zz.area.state", codeLength: 2, collect: true },
    { id: "county", labelKey: "zz.area.county", codeLength: 5, collect: true },
  ],
  areas: { "01": "North", "01001": "Hill County", "02": "South", "02001": "River County" },
  targetKey: "zz.area.target",
};
const place: ValidatorPlugin = {
  id: "zz/place",
  version: 1,
  strength: "format",
  severity: "block",
  appliesTo: ["text"],
  validate: () => ({ valid: true }),
};
const catalogField: FieldDefinition = {
  id: "place",
  type: "text",
  labelKey: "zz.place",
  required: false,
  validators: [{ id: "zz/place", version: 1 }],
  area: { catalog: "zz-areas", level: "county" },
  reviewRole: "none",
  privacyClass: "identity",
  retention: "until-purge",
};
const registry = {
  ...createFieldRegistry([place], [], [catalogField]),
  areaCatalog: (id: string) => (id === "zz-areas" ? catalog : undefined),
};
const asking = (area: FieldDefinition["area"], required = true) => [{ ...catalogField, required, area }];

describe("a pack's own area catalog", () => {
  it("collects at the pack's levels, and requires one area of a level it collects", () => {
    expect(areaSelectionsValid(asking({ catalog: "zz-areas", level: "county" }, false), registry)).toBe(true);
    expect(areaSelectionsValid(asking({ catalog: "zz-areas", level: "state", requiredAreaCode: "02" }), registry)).toBe(
      true,
    );
    expect(
      areaSelectionsValid(asking({ catalog: "zz-areas", level: "county", requiredAreaCode: "01001" }), registry),
    ).toBe(true);
    expect(
      areaSelectionsValid(asking({ catalog: "zz-areas", level: "county", requiredAreaCode: "01" }), registry),
    ).toBe(true);
  });
  it("refuses another pack's levels, a code of no level, a match deeper than what is collected, or an unknown one", () => {
    expect(areaSelectionsValid(asking({ catalog: "zz-areas", level: "parish" }, false), registry)).toBe(false);
    expect(
      areaSelectionsValid(asking({ catalog: "zz-areas", level: "county", requiredAreaCode: "0100" }), registry),
    ).toBe(false);
    expect(
      areaSelectionsValid(asking({ catalog: "zz-areas", level: "state", requiredAreaCode: "01001" }), registry),
    ).toBe(false);
    expect(
      areaSelectionsValid(asking({ catalog: "zz-areas", level: "county", requiredAreaCode: "03001" }), registry),
    ).toBe(false);
  });
  it("finds a code's level by its length", () => {
    expect(areaLevelOf(catalog.levels, "02001")?.id).toBe("county");
    expect(areaLevelOf(catalog.levels, "020")).toBeUndefined();
  });
});
