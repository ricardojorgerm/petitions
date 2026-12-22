// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { parseSiteConfig } from "@petitions/core";
import example from "./site.example.ts";

describe("config/site.example.ts", () => {
  it("is valid and satisfies the window constraints", () => {
    expect(() => parseSiteConfig(example)).not.toThrow();
  });
});
