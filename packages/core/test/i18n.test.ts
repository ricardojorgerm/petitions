// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Language negotiation honors explicit refusals and valid HTTP quality values; the catalogues repeat no key. */
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createTranslator, languageName, negotiateLocale } from "../src/i18n.ts";
import { ERROR_STATUS, ERROR_WORDS, type ErrorCode } from "../src/errors.ts";

it("orders supported languages by quality and ignores refused or malformed preferences", () => {
  const choose = (header: string) => negotiateLocale(header, ["pt-PT", "en", "mwl"], "pt-PT");
  expect(choose("pt-PT;q=0,en;q=0.5")).toBe("en");
  expect(choose("pt-PT;q=invalid,mwl;q=0.7,en;q=0.5")).toBe("mwl");
  expect(choose("pt-PT;q=2,en;q=1")).toBe("en");
  expect(choose("pt-PT;q=-1,en")).toBe("en");
  expect(choose("pt-PT;q=0.1234,en;q=0.1")).toBe("en");
  expect(choose("PT-pt; Q=0.2,en;q=0.9")).toBe("en");
  expect(choose("mwl;q=0.7,en;q=0.7")).toBe("mwl");
  expect(choose("en-US,pt-PT;q=0.5")).toBe("en");
});

it("no message catalogue repeats a key (a repeated key silently replaces the first)", () => {
  const directory = new URL("../../../locales/", import.meta.url);
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".json"))) {
    const locale = file.replace(/\.json$/, "");
    const text = readFileSync(new URL(file, directory), "utf8");
    const keys = [...text.matchAll(/^ {2}"([^"]+)":/gm)].map((match) => match[1]!);
    const repeated = keys.filter((key, index) => keys.indexOf(key) !== index);
    expect(repeated, locale).toEqual([]);
  }
});

it("formats numbers, dates and names where ICU has no data, never in the host's conventions", () => {
  // Interslavic borrows Polish number and name conventions, with its own month names.
  const isv = createTranslator("isv", {});
  expect(isv.day("2026-08-03")).toBe("3 avg 2026");
  expect(isv.number(1234567)).toMatch(/^1\s234\s567$/);
  // Toki Pona: plain digits and the date in numbers, year first.
  const tok = createTranslator("tok", {});
  expect(tok.number(1234567)).toBe("1234567");
  expect(tok.day("2026-12-19")).toBe("2026-12-19");
  expect(createTranslator("ia", {}).day("2026-12-19")).toBe("19 dec 2026");
  expect(languageName("isv", "en")).toBe("Medžuslovjansky");
  expect(languageName("pt-PT", "tok")).toMatch(/^toki Potuke/);
});

it("every refusal the server gives has words in every language, its own or ones it names", () => {
  for (const file of readdirSync(new URL("../../../locales/", import.meta.url))) {
    const keys = Object.keys(JSON.parse(readFileSync(new URL(`../../../locales/${file}`, import.meta.url), "utf8")));
    const unworded = (Object.keys(ERROR_STATUS) as ErrorCode[]).filter((code) => {
      const words = ERROR_WORDS[code] ?? `error.${code}`;
      return !keys.some((key) => key === words || key.startsWith(`${words}.`));
    });
    expect(unworded, file).toEqual([]);
  }
});
