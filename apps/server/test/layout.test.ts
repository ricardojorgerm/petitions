// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator } from "@petitions/core";
import { html } from "@petitions/rendering";
import { layout } from "../src/views/layout.ts";

const messages = JSON.parse(readFileSync(new URL("../../../locales/mwl.json", import.meta.url), "utf8")) as Record<
  string,
  string
>;

const page = (locales: readonly string[], menuLocales?: readonly string[]) =>
  layout({
    t: createTranslator("mwl", messages),
    locales,
    ...(menuLocales ? { menuLocales } : {}),
    title: "Petiçones",
    body: html`<h1>Petiçones</h1>`,
    styleIntegrity: "sha384-test",
    currentUrl: "https://example.test/ua-peticon?text=pt-PT#assinar",
    social: {
      url: "https://example.test/ua-peticon?lang=mwl",
      image: "https://example.test/ua-peticon/partilhar/preview.png",
      title: "Petiçones",
      description: "Assine esta petiçon",
    },
  }).value;

describe("language controls", () => {
  it("offers configured Mirandés in both language controls and preserves the current petition text", () => {
    const rendered = page(["pt-PT", "mwl", "en"]);
    expect(rendered).toContain('<html lang="mwl">');
    expect(rendered.match(/hreflang="mwl"/g)).toHaveLength(2);
    expect(rendered).toContain('href="/ua-peticon?text=pt-PT&amp;lang=mwl#assinar"');
    expect(rendered).toMatch(/aria-label="Mirandés"\s+aria-current="true"/);
    expect(rendered).toContain('content="mwl_PT"');
    expect(rendered).toContain('content="pt_PT"');
    expect(rendered).toContain('content="en_GB"');
    expect(rendered).toContain("La mie cuonta");
  });

  it("does not advertise languages disabled by the operator", () => {
    const rendered = page(["mwl"]);
    expect(rendered).not.toContain('hreflang="en"');
    expect(rendered).not.toContain('hreflang="pt-PT"');
    expect(rendered).not.toContain('property="og:locale:alternate"');
  });

  it("keeps footer-only languages out of the header, except the one being read", () => {
    const header = (rendered: string) =>
      rendered.slice(rendered.indexOf("header-languages"), rendered.indexOf("nav-create"));
    const footer = (rendered: string) => rendered.slice(rendered.indexOf("footer-languages"));
    const all = ["pt-PT", "mwl", "en", "ia", "isv", "tok"];
    const reading = page(all, ["pt-PT", "en"]);
    // The page is in Mirandés, which is not a menu language: the header still shows it, marked as current.
    expect(header(reading)).toMatch(/hreflang="mwl"[\s\S]*aria-current="true"/);
    expect(header(reading)).not.toContain('hreflang="tok"');
    expect(header(reading)).not.toContain('hreflang="ia"');
    for (const locale of all) expect(footer(reading)).toContain(`hreflang="${locale}"`);
    expect(footer(reading)).toContain(">toki pona<");
  });
});
