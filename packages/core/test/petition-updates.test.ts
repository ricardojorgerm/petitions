// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { isPetitionUpdate } from "../src/petition-updates.ts";

const progress = {
  type: "progress",
  title: "Primeira reunião",
  body: "Reunimos com a Câmara.",
  outcome: null,
  evidenceUrl: "",
};

describe("isPetitionUpdate", () => {
  it("accepts a well-formed update of each kind", () => {
    expect(isPetitionUpdate(progress)).toBe(true);
    expect(isPetitionUpdate({ ...progress, type: "outcome", outcome: "won" })).toBe(true);
  });

  it("checks the fields themselves, not their string conversion", () => {
    // ["progress"] converts to "progress", but it is not the string the type promises.
    expect(isPetitionUpdate({ ...progress, type: ["progress"] })).toBe(false);
    expect(isPetitionUpdate({ ...progress, type: "outcome", outcome: ["won"] })).toBe(false);
    expect(isPetitionUpdate({ ...progress, type: { toString: () => "progress" } })).toBe(false);
  });

  it("keeps an outcome only on outcome updates", () => {
    expect(isPetitionUpdate({ ...progress, outcome: "won" })).toBe(false);
    expect(isPetitionUpdate({ ...progress, type: "outcome", outcome: null })).toBe(false);
  });
});
