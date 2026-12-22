// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Sharing views & layout invariants: word/line wrapping, social card pills, support-badge fitting, and share messages. */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createTranslator } from "@petitions/core";
import { BRAND } from "@petitions/core/brand";
import {
  balancedLines,
  fitShareMessageTitle,
  fitTitle,
  illustrationPlace,
  shareMessage,
  socialCardSvg,
  wrapWords,
  type CardShape,
} from "@petitions/rendering";
import { fitAddress, fitTitle as fitBadgeTitle } from "../src/lib/sharing/support-badge.ts";

describe("text wrapping & social card layout", () => {
  it("breaks oversized tokens without splitting UTF-16 surrogate pairs and respects line/width bounds", () => {
    expect(wrapWords("  abcdefghij 😀😀😀  ", (text) => Array.from(text).length <= 4)).toEqual([
      "abcd",
      "efgh",
      "ij",
      "😀😀😀",
    ]);
    const glyphArb = fc
      .array(fc.constantFrom("a", "é", "😀", " ", "bc"), { minLength: 1, maxLength: 40 })
      .map((s) => s.join(""));
    fc.assert(
      fc.property(
        glyphArb,
        fc.integer({ min: 4, max: 16 }),
        fc.integer({ min: 1, max: 5 }),
        (text, limit, maxLines) => {
          const wrapped = wrapWords(text, (chunk) => Array.from(chunk).length <= limit);
          for (const line of wrapped) {
            expect(Array.from(line).length).toBeLessThanOrEqual(limit);
            expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
          }
          const balanced = balancedLines(text, limit, maxLines);
          expect(balanced.lines.length).toBeLessThanOrEqual(maxLines);
          for (const line of balanced.lines) expect(Array.from(line).length).toBeLessThanOrEqual(limit);
        },
      ),
    );
  });

  it("omits the social-card pill when a long site name leaves no room, keeping non-negative SVG widths", () => {
    const card = (siteName: string, shape: CardShape) =>
      socialCardSvg(
        {
          title: "Mais árvores no bairro",
          siteName,
          host: "peticoes.example",
          text: { by: "por", cta: "Assine agora", urgency: "Fecha dentro de 3 dias" },
        },
        shape,
      );
    for (const shape of ["wide", "square"] as const) {
      const crowded = card("Petições e Iniciativas Cidadãs da Região Autónoma", shape);
      expect(crowded).not.toContain("data-pill");
      expect([...crowded.matchAll(/width="(-?[\d.]+)"/g)].every(([, width]) => Number(width) >= 0)).toBe(true);
      expect(card("Petições", shape)).toContain("Fecha dentro de 3 dias");
    }
  });

  it("draws the operator's logo at its own proportions, the name after it in the operator's font, in its colours", () => {
    const input = {
      title: "Mais árvores",
      siteName: "Petições",
      host: "peticoes.example",
      text: { by: "por", cta: "Assine", urgency: "" },
    };
    const brand = {
      logo: { src: "data:image/png;base64,AA", aspect: 2.5 },
      nameFont: { src: "/name-font.ttf", family: "Sans Nome" },
    };
    const own = socialCardSvg(input, "wide", brand);
    // The mark is 48 high on the wide card: the logo is 120 wide, and the name starts 14 after it.
    expect(own).toMatch(/<image\s+href="data:image\/png;base64,AA"\s+x="64"\s+y="32"\s+width="120"\s+height="48"/);
    expect(own).toMatch(/<text\s+x="198"[^>]*font-family="&#39;Sans Nome&#39;, Georgia, serif"/);
    expect(own).not.toContain("<path");
    const builtIn = socialCardSvg(input, "wide");
    expect(builtIn).not.toContain("<image");
    // The site's own colours, where it has them.
    const colours = { ...BRAND, light: { ...BRAND.light, accent: "#7a2e52", strip: "#531c35" } };
    expect(socialCardSvg(input, "wide", { colours })).toMatch(/fill="#7a2e52"[\s\S]*fill="#531c35"/);
    expect(builtIn).toMatch(new RegExp(`fill="${BRAND.light.accent}"[\\s\\S]*fill="${BRAND.light.strip}"`));
    expect(builtIn).toMatch(/<text\s+x="126"[^>]*font-family="Libre Caslon Text, Georgia, serif"/);
  });
});

describe("support badge fitting", () => {
  function stubContext(): CanvasRenderingContext2D {
    const context = { font: "" } as { font: string; measureText(text: string): { width: number } };
    context.measureText = (text) => ({ width: text.length * Number(/(\d+)px/.exec(context.font)![1]) * 0.5 });
    return context as unknown as CanvasRenderingContext2D;
  }
  const font = (size: number) => `${size}px sans`;

  it("shrinks title before cutting, preserving an existing ellipsis, and cuts only past the smallest size", () => {
    const fits = fitBadgeTitle(stubContext(), "Biblioteca aberta ao sábado", 460, 4, 64, 40, font);
    expect(fits.size).toBe(64);
    expect(fits.lines.join(" ")).toBe("Biblioteca aberta ao sábado");
    for (const title of [
      "Mais árvores e sombra em todos os bairros da cidade, já neste verão",
      "Mais árvores e sombra em todos os bairros da cidade, já neste verão…",
    ]) {
      const { size, lines } = fitBadgeTitle(stubContext(), title, 460, 4, 64, 40, font);
      expect(size).toBeLessThan(64);
      expect(lines.join(" ")).toBe(title);
    }
    const cut = fitBadgeTitle(stubContext(), "palavra ".repeat(60).trim(), 460, 4, 64, 40, font);
    expect(cut.size).toBe(40);
    expect(cut.lines.at(-1)).toMatch(/…$/);
  });

  it("fits addresses losslessly within font bounds, breaking at a slash when needed", () => {
    expect(fitAddress(stubContext(), "peticoes.example/curta", 800, 38, 26, font)).toEqual({
      size: 38,
      lines: ["peticoes.example/curta"],
    });
    const slugArb = fc.stringMatching(/^[a-z0-9-]{4,80}$/).map((slug) => `peticoes.example/${slug}`);
    fc.assert(
      fc.property(slugArb, (address) => {
        const { size, lines } = fitAddress(stubContext(), address, 800, 38, 26, font);
        expect(size).toBeGreaterThanOrEqual(26);
        expect(size).toBeLessThanOrEqual(38);
        expect(lines.join("")).toBe(address);
      }),
    );
  });
});

describe("share message & title fitting", () => {
  const messages = (locale: string) =>
    JSON.parse(readFileSync(new URL(`../../../locales/${locale}.json`, import.meta.url), "utf8")) as Record<
      string,
      string
    >;
  const pt = createTranslator("pt-PT", messages("pt-PT"));
  const en = createTranslator("en", messages("en"));
  const title = "Mais árvores, sombra e bebedouros nos nossos bairros";
  const url = "https://peticoes.example/arvores-sombra";
  const message = (t = pt, received?: number, goal?: number) =>
    shareMessage(t, { lead: t.t("share.neutral"), title, url, received, goal });

  it("formats counts, goals, singulars, zero-count omission, and urgency cleanly across locales", () => {
    expect(message(pt, 19, 25)).toBe(`Assine esta petição: ${title} — 19 de 25 assinaturas, faltam 6.\n${url}\n`);
    expect(message(en, 19, 25)).toBe(`Sign this petition: ${title} — 19 of 25 signatures, 6 to go.\n${url}\n`);
    expect(message(pt, 0, 100)).toBe(`Assine esta petição: ${title}\n${url}\n`);
    expect(message(pt, 1)).toContain("— 1 assinatura.");
    expect(message(en, 24, 25)).toContain("— 24 of 25 signatures, 1 to go.");
    expect(message(en, 30, 30)).toContain("— 30 of 30 signatures.");
    expect(
      shareMessage(pt, {
        lead: "Assine esta petição:",
        title: "Autocarros",
        url,
        received: 13,
        goal: 40,
        urgency: "Fecha dentro de 2 dias",
      }),
    ).toBe(`Assine esta petição: Autocarros — 13 de 40 assinaturas, faltam 27. Fecha dentro de 2 dias.\n${url}\n`);
  });

  it("truncates titles within max length, drops emoji, and avoids trailing linking words", () => {
    expect(fitShareMessageTitle("🌳 Mais árvores")).toBe("Mais árvores");
    const long =
      "Mais árvores, sombra e bebedouros em todos os bairros da cidade, já neste verão, com manutenção garantida";
    for (const max of [30, 50, 70, 90]) {
      const cut = fitTitle(long, max);
      expect(cut.length).toBeLessThanOrEqual(max);
      expect(cut).not.toMatch(/\b(da|de|do|já|neste|em|e|com|os)…$/);
    }
    const wordArb = fc
      .array(fc.constantFrom("árvores", "bairro", "sombra", "🌳", "da", "e"), { minLength: 1, maxLength: 30 })
      .map((w) => w.join(" "));
    fc.assert(
      fc.property(wordArb, fc.integer({ min: 15, max: 90 }), (raw, max) => {
        const fitted = fitTitle(raw, max);
        expect(fitted.length).toBeLessThanOrEqual(max);
        expect(fitted).not.toContain("🌳");
      }),
    );
  });

  it("draws the name's image in place of the typed name, and the words in the text font", () => {
    const input = {
      title: "Mais árvores",
      siteName: "Petições",
      host: "peticoes.example",
      text: { by: "por", cta: "Assine", urgency: "" },
    };
    const own = socialCardSvg(input, "wide", {
      nameImage: { src: "data:image/png;base64,NAME", aspect: 3 },
      textFont: { family: "Sans Texto", regular: "/text-font.ttf", bold: "/text-font-bold.ttf", title: "" },
    });
    // As tall as the mark (48), 14 after it; the name is not typed as well.
    expect(own).toMatch(/<image\s+href="data:image\/png;base64,NAME"\s+x="126"\s+y="32"\s+width="144"\s+height="48"/);
    expect(own).not.toContain("Petições");
    expect(own).toContain('font-family="&#39;Sans Texto&#39;, system-ui, sans-serif"');
    const builtIn = socialCardSvg(input, "wide");
    expect(builtIn).not.toContain("<image");
    expect(builtIn).toMatch(/<text[^>]*>Petições<\/text\s*>/);
    expect(builtIn).toContain('font-family="&#39;Public Sans&#39;, system-ui, sans-serif"');
  });

  describe("a site's own cards", () => {
    const input = {
      title: "Mais sombra nos recreios das escolas públicas",
      siteName: "Petições",
      host: "peticoes.example",
      path: "/mais-sombra-nos-recreios-das-escolas-publicas",
      received: 19,
      goal: 25,
      author: { name: "Maria Albuquerque", verified: false },
      text: {
        by: "Por",
        cta: "Assine agora",
        urgency: "",
        tag: "Até 4 jan",
        hero: "19 / 25",
        heroLabel: "assinaturas",
      },
    };
    const light = { background: "#ddefff", ink: "#2c302a", dark: false, highlight: "#2c302a" };
    const dark = { background: "#0d234b", ink: "#ffffff", dark: true, highlight: "#ffb52e" };
    const shown = { count: false, deadline: false, author: false };
    const cards = (wide: object = {}, square: object = {}) => ({
      cards: { wide: { ...light, ...wide }, square: { ...dark, ...square } },
    });
    const foot = { src: "data:image/png;base64,FOOT", aspect: 8 };
    // An illustration and a strip that are solid all over, the illustration stood where the site's settings stand it.
    const solid = () => true;
    const art = (shape: "wide" | "square", over?: typeof foot) => ({
      src: "data:image/png;base64,ART",
      ...illustrationPlace(shape, { aspect: 1, solid }, over && { ...over, solid }),
      aspect: 1,
    });
    const image = art("wide");

    it("draw a strip above the wide card's last row: the call to action left and the address right, on a band", () => {
      const band = "#204789";
      for (const look of [{ foot }, { foot, image: art("wide", foot) }]) {
        const card = socialCardSvg(input, "wide", cards({ ...look, band, highlight: "#fefefe" }));
        // As wide as the card (1200 by 630) and a little over, so no edge shows; the band starts on a whole pixel.
        expect(card).toMatch(/href="data:image\/png;base64,FOOT"\s+x="-3"\s+y="405"\s+width="1208"\s+height="151"/);
        expect(card).toMatch(/<rect\s+x="0"\s+y="555"\s+width="1200"\s+height="75"\s+rx="0"\s+fill="#204789"/);
        // Both on one line of the band, in the band's text colour; the address ends at the right margin.
        const action = /<text x="64" y="([\d.]+)"[^>]*fill="#fefefe"[^>]*data-card-cta/.exec(card)!;
        const address =
          /<text x="1136" y="([\d.]+)"[^>]*text-anchor="end"[^>]*fill="#fefefe"[^>]*data-card-address/.exec(card)!;
        expect(address[1]).toBe(action[1]);
        expect(Number(action[1])).toBeGreaterThan(555);
        // Every other word, and the illustration, is above the strip.
        const baselines = [...card.matchAll(/<text[^>]*?\sy="([\d.]+)"/g)].map((match) => Number(match[1]));
        expect(baselines.filter((baseline) => baseline > 405)).toHaveLength(2);
        const drawn =
          /href="data:image\/png;base64,ART"\s+x="[\d.]+"\s+y="([\d.]+)"\s+width="[\d.]+"\s+height="([\d.]+)"/.exec(
            card,
          );
        // The illustration starts nearer the top than without a strip, and ends a margin above the strip's drawing.
        if ("image" in look) {
          expect(Number(drawn![1])).toBe(16);
          expect(Number(drawn![1]) + Number(drawn![2])).toBeLessThanOrEqual(405 - 24);
          expect(Number(drawn![2])).toBeGreaterThan(340);
        }
      }
      // A long address shrinks to stay on the row.
      const long = socialCardSvg({ ...input, path: `/${"a".repeat(80)}` }, "wide", cards({ foot, band }));
      expect(Number(/font-size="(\d+)" text-anchor="end"/.exec(long)![1])).toBeLessThan(36);
    });

    it("leave off a card what the site hides: the count and its bar, the pill, the author", () => {
      for (const shape of ["wide", "square"] as const) {
        const full = socialCardSvg(input, shape, cards());
        for (const part of ["19 / 25", "data-pill", "Maria Albuquerque"]) expect(full).toContain(part);
        const counted = socialCardSvg(input, shape, { ...cards(), hides: { ...shown, count: true } });
        expect(counted).not.toContain("19 / 25");
        expect(counted).not.toContain("assinaturas");
        expect(counted).not.toContain("fill-opacity");
        expect(counted).toContain("data-pill");
        const dated = socialCardSvg(input, shape, { ...cards(), hides: { ...shown, deadline: true } });
        expect(dated).not.toContain("data-pill");
        expect(dated).toContain("Maria Albuquerque");
        const unsigned = socialCardSvg(input, shape, { ...cards(), hides: { ...shown, author: true } });
        expect(unsigned).not.toContain("Maria Albuquerque");
        expect(unsigned).toContain("19 / 25");
      }
    });

    it("draw the name's image larger where it stands alone, the illustration in the logo's place", () => {
      const nameImage = { src: "data:image/png;base64,NAME", aspect: 3 };
      const name = /base64,NAME"\s+x="(\d+)"\s+y="(\d+)"\s+width="[\d.]+"\s+height="([\d.]+)"/;
      expect(name.exec(socialCardSvg(input, "wide", { ...cards(), nameImage }))!.slice(2)).toEqual(["32", "48"]);
      expect(name.exec(socialCardSvg(input, "wide", { ...cards({ image }), nameImage }))!.slice(1)).toEqual([
        "64",
        "64",
        "73",
      ]);
      const square = socialCardSvg(input, "square", {
        ...cards({}, { image: art("square") }),
        nameImageDark: nameImage,
        nameImage,
      });
      expect(name.exec(square)!.slice(1)).toEqual(["88", "88", "100.3"]);
    });

    it("stand an illustration over a strip as tall as keeps its drawing clear of the strip's, up to a third of the width", () => {
      // The strip (1200 by 150, from 405 down) is drawn in its lower half only: the illustration may reach 43 into it.
      const lower = { aspect: 8, solid: (_across: number, down: number) => down >= 0.5 };
      const all = illustrationPlace("wide", { aspect: 1, solid }, lower);
      expect(all).toMatchObject({ x: 768, y: 16, height: 400, beside: true });
      // A strip drawn to its top keeps the illustration above it.
      const { height } = illustrationPlace("wide", { aspect: 1, solid }, { aspect: 8, solid });
      expect(height).toBeLessThan(400);
      expect(16 + height).toBeLessThanOrEqual(405 - 24);
      // An illustration drawn in its upper half only stands taller than one drawn all over.
      const upper = illustrationPlace(
        "wide",
        { aspect: 1, solid: (_across, down) => down < 0.5 },
        { aspect: 8, solid },
      );
      expect(upper.height).toBeGreaterThan(height);
    });

    it("leave the kit's gap under a name that stands alone, and step a long title down before cutting it", () => {
      const nameImage = { src: "data:image/png;base64,NAME", aspect: 3 };
      const long = "Pela reabertura imediata do centro de saúde de Vila Nova de Foz Côa aos fins de semana e feriados";
      const titles = (card: string) =>
        [...card.matchAll(/<text[^>]*?\sy="([\d.]+)"\s+font-size="(\d+)"\s+style="[^"]+">([^<]*)</g)].map(
          ([, y, size, text]) => ({ y: Number(y), size: Number(size), text: text! }),
        );
      const look = { foot, band: "#204789", image: art("wide", foot) };
      const brand = { ...cards(look), nameImage, hides: { count: true, deadline: true, author: true } };
      // The name ends at 137; the title's first line starts 80 under it or lower.
      const [first] = titles(socialCardSvg(input, "wide", brand));
      expect(first!.y - first!.size * 0.78).toBeGreaterThanOrEqual(137 + 80);
      // Without smaller sizes the long title is cut; with them it is whole, in at most three lines.
      const cut = titles(socialCardSvg({ ...input, title: long }, "wide", brand));
      expect(cut.at(-1)!.text).toMatch(/…$/);
      const steps = [48, 40, 36].map((size) => [size, 3] as const);
      const whole = titles(
        socialCardSvg({ ...input, title: long }, "wide", {
          ...cards({ ...look, steps }),
          ...brand,
          cards: cards({ ...look, steps }).cards,
        }),
      );
      expect(whole.map((line) => line.text).join(" ")).toBe(long);
      expect(whole.length).toBeLessThanOrEqual(3);
      expect(whole[0]!.size).toBeLessThan(cut[0]!.size);
    });

    it("fit more of a title on a line where the site sets its letters closer", () => {
      const lines = (tracking: number) =>
        socialCardSvg({ ...input, title: "Mais sombra nos recreios das escolas públicas do concelho" }, "square", {
          textFont: {
            family: "Sans",
            regular: "/r.ttf",
            bold: "/b.ttf",
            title: "",
            heading: { weight: 700, tracking },
          },
        }).match(/style="">/g)!.length;
      expect(lines(-0.05)).toBeLessThan(lines(0));
    });

    it("set titles in the site's heading weight and spacing, and in bold without", () => {
      const textFont = {
        family: "Sans",
        regular: "/r.ttf",
        bold: "/b.ttf",
        title: "font-weight:600;letter-spacing:-0.035em",
      };
      for (const shape of ["wide", "square"] as const) {
        expect(socialCardSvg(input, shape, { textFont })).toMatch(
          /style="font-weight:600;letter-spacing:-0.035em">Mais sombra/,
        );
        expect(socialCardSvg(input, shape)).toMatch(/style="font-weight:700">Mais sombra/);
      }
    });

    it("lift the square card's call to action and address off the foot where no band is behind them", () => {
      const baseline = (card: string) => Number(/y="([\d.]+)"[^>]*data-card-address/.exec(card)![1]);
      expect(baseline(socialCardSvg(input, "square", cards({}, { band: "#22402d" })))).toBe(1169.6);
      expect(baseline(socialCardSvg(input, "square", cards()))).toBe(1109.6);
    });

    it("draw each card in its colours, the call to action in its highlight, and the name's image for its surface", () => {
      const names = {
        nameImage: { src: "data:image/png;base64,NAME", aspect: 3 },
        nameImageDark: { src: "data:image/png;base64,PALE", aspect: 3 },
      };
      const wide = socialCardSvg(input, "wide", { ...cards(), ...names });
      expect(wide).toMatch(/<rect\s+x="0"\s+y="0"\s+width="1200"\s+height="630"\s+rx="0"\s+fill="#ddefff"/);
      expect(wide).toMatch(/<g font-family="[^"]+" fill="#2c302a"/);
      expect(wide).toContain("base64,NAME");
      expect(wide).not.toContain("base64,PALE");
      const square = socialCardSvg(input, "square", { ...cards(), ...names });
      expect(square).toMatch(/<rect\s+x="0"\s+y="0"\s+width="1200"\s+height="1200"\s+rx="0"\s+fill="#0d234b"/);
      expect(square).toMatch(/<text[^>]*fill="#ffb52e"[^>]*data-card-cta/);
      expect(square).toContain("base64,PALE");
      expect(square).not.toContain("base64,NAME");
    });

    it("draw the illustration in the logo's place: beside the text on the wide card, above the title on the square", () => {
      const logo = { src: "data:image/png;base64,LOGO", aspect: 2 };
      const wide = socialCardSvg(input, "wide", { ...cards({ image }), logo });
      // On the right, centred above the call to action, 456 of the card's 1200 wide.
      expect(wide).toMatch(/base64,ART"\s+x="712"\s+y="32"\s+width="456"\s+height="456"/);
      expect(wide).not.toContain("base64,LOGO");
      expect(socialCardSvg(input, "wide", cards({ image }))).not.toContain("<path");
      expect(socialCardSvg(input, "wide", { ...cards(), logo })).toContain("base64,LOGO");
      // The title and the author stay left of it.
      const title = /<text\s+x="64"[^>]*font-size="(\d+)"[^>]*>\s*Mais sombra([^<]*)</.exec(wide)!;
      expect(Array.from(`Mais sombra${title[2]}`).length * Number(title[1]) * 0.54).toBeLessThanOrEqual(712 - 64);
      // A third of the square card's width, in its top right corner; the title starts under it.
      const square = socialCardSvg(input, "square", cards({}, { image: art("square") }));
      expect(square).toMatch(/base64,ART"\s+x="712"\s+y="40"\s+width="400"\s+height="400"/);
      const first = /<text[^>]*?\sy="([\d.]+)"[^>]*>\s*Mais sombra/.exec(square)!;
      expect(Number(first[1])).toBeGreaterThan(440);
    });
  });
});
