// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator } from "@petitions/core";
import { milestoneBar } from "../src/petition-view.ts";

const messages = (locale: string) =>
  JSON.parse(readFileSync(new URL(`../../../locales/${locale}.json`, import.meta.url), "utf8")) as Record<
    string,
    string
  >;
const pt = createTranslator("pt-PT", messages("pt-PT"));
const render = (milestones: number[], received: number) => {
  const bar = milestoneBar(milestones, received, pt);
  return bar === false ? false : bar.value.replace(/\s+/g, " ");
};

describe("goals display", () => {
  it("shows the next goal with what is left and a native progress bar filled in the markup", () => {
    const out = render([1000, 500, 100, 500], 427) as string;
    expect(out).toContain("Faltam 73 para chegar a 500");
    expect(out).toMatch(
      /role="progressbar" aria-valuemin="0" aria-valuemax="500" aria-valuenow="427" aria-labelledby="goal-next"/,
    );
    // The visible bar is one SVG fill whose width is in the markup from the start.
    expect(out).toContain('<rect class="meter-fill" x="0" y="0" width="85.4" height="10">');
    // The latest passed goal is celebrated below the bar, without an offset tick label.
    expect(out).toContain('class="goal-passed"');
    expect(out).toContain("Objetivo de 100 alcançado");
    expect(out).not.toContain('class="meter-label"');
    expect(out).not.toContain("<details");
    expect(out).not.toContain("100 assinaturas");
    expect(out).not.toContain("1000");
  });

  it("names no invented target when every goal is met", () => {
    const out = render([100, 2500], 2500) as string;
    expect(out).toContain("Objetivo alcançado: 2500");
    expect(out).not.toContain("<progress");
  });

  it("shows nothing without goals", () => {
    expect(render([], 3)).toBe(false);
  });
});
