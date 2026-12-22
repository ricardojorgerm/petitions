// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EXPLORE_DEFAULTS, exploreSearch, parseExploreParams } from "../src/explore.ts";
import { momentumScore } from "../src/services/petitions/explore-snapshot.ts";

describe("Explore parameters", () => {
  it("defaults to open petitions gaining momentum, page 1", () => {
    expect(parseExploreParams({})).toEqual(EXPLORE_DEFAULTS);
  });

  it("reads every parameter", () => {
    expect(parseExploreParams({ q: "  árvores ", estado: "todas", ordem: "a-z", pagina: "3" })).toEqual({
      text: "árvores",
      status: "all",
      order: "title",
      page: 3,
    });
  });

  it("falls back to defaults for anything invalid", () => {
    expect(parseExploreParams({ estado: "escondidas", ordem: "aleatória", pagina: "0" })).toEqual(EXPLORE_DEFAULTS);
    for (const inherited of ["constructor", "toString", "__proto__"])
      expect(parseExploreParams({ estado: inherited, ordem: inherited })).toEqual(EXPLORE_DEFAULTS);
    for (const pagina of ["-1", "1.5", "abc", "99999999", ""]) expect(parseExploreParams({ pagina }).page).toBe(1);
    expect(parseExploreParams({ q: "x".repeat(500) }).text).toHaveLength(200);
  });

  it("only orders by closing date when showing open petitions", () => {
    expect(parseExploreParams({ ordem: "a-fechar" }).order).toBe("closing");
    expect(parseExploreParams({ ordem: "a-fechar", estado: "terminadas" }).order).toBe("momentum");
  });

  it("builds short links that read back the same", () => {
    expect(exploreSearch(EXPLORE_DEFAULTS)).toBe("");
    const params = parseExploreParams({ q: "casa & rua", estado: "terminadas", ordem: "recebidas", pagina: "2" });
    const search = exploreSearch(params);
    expect(search).toBe("?q=casa+%26+rua&estado=terminadas&ordem=recebidas&pagina=2");
    expect(parseExploreParams(Object.fromEntries(new URLSearchParams(search)))).toEqual(params);
    expect(exploreSearch(params, 1)).not.toContain("pagina");
  });
});

describe("gaining momentum score", () => {
  it("rewards acceleration over steady volume, damps tiny starts, and is monotone in recent signatures", () => {
    expect(momentumScore(10, 2)).toBeGreaterThan(momentumScore(300, 300));
    expect(momentumScore(300, 300)).toBeGreaterThan(momentumScore(1, 0));
    expect(momentumScore(1, 0)).toBeGreaterThan(0);
    expect(momentumScore(0, 0)).toBe(0);
    expect(momentumScore(500, 1000)).toBeLessThan(0);
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 1, max: 500 }),
        (recent, prior, extra) =>
          momentumScore(recent + extra, prior) >= momentumScore(recent, prior) &&
          momentumScore(recent, prior + extra) <= momentumScore(recent, prior),
      ),
    );
  });
});
