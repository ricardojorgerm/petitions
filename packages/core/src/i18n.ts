// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Minimal i18n: flat message catalogs ("key": "text with {placeholders}"),
 * loaded from /locales/*.json. Shared by server templates and page modules.
 */

import { dayStart } from "./dates.ts";

export type Messages = Readonly<Record<string, string>>;

export interface Translator {
  locale: string;
  t(key: string, params?: Readonly<Record<string, string | number>>): string;
  number(value: number): string;
  day(day: string): string;
}

/**
 * The locale whose conventions format numbers, months and language names. ICU lacks Mirandese and
 * Interslavic: Mirandese uses Portugal's conventions, Interslavic the closest Slavic language ICU knows
 * (Polish: no separator in four-digit numbers, "portugalski", "angielski"), never the host's locale.
 */
export function formatLocale(locale: string): string {
  return locale === "mwl" ? "pt-PT" : locale === "isv" ? "pl" : locale;
}

/** Short month names ICU has no data for. */
const MONTHS: Readonly<Record<string, readonly string[]>> = {
  mwl: ["jan", "feb", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nob", "dez"],
  isv: ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "avg", "sep", "okt", "nov", "dec"],
};

/** Resolves message templates and formats their numeric parameters. */
export function formatMessages(
  locale: string,
  messages: Messages,
  fallback: Messages = {},
): Pick<Translator, "t" | "number"> {
  // Toki Pona writes plain digits: ICU's data groups them in pairs ("1 23 45 67").
  const number = Intl.NumberFormat(formatLocale(locale), locale === "tok" ? { useGrouping: false } : {}).format;
  return {
    number,
    t(key, params) {
      const template = Object.hasOwn(messages, key)
        ? messages[key]!
        : Object.hasOwn(fallback, key)
          ? fallback[key]!
          : key;
      return template.replace(/\{(\w+)\}/g, (match, name: string) => {
        const value = params?.[name];
        return typeof value === "number" ? number(value) : (value ?? match);
      });
    },
  };
}

export function createTranslator(locale: string, messages: Messages, fallback?: Messages): Translator {
  // Formatting the month separately keeps ICU from using a numeric month in pt-PT.
  const monthFormat = Intl.DateTimeFormat(formatLocale(locale), { month: "short", timeZone: "UTC" });
  return {
    locale,
    ...formatMessages(locale, messages, fallback),
    day(day) {
      // Toki Pona has no settled month names: the date in numbers, year first, reads the same to everyone.
      if (locale === "tok") return day;
      const date = dayStart(day);
      const month = MONTHS[locale]?.[date.getUTCMonth()] ?? monthFormat.format(date).replace(/\./g, "");
      return `${date.getUTCDate()} ${month} ${date.getUTCFullYear()}`;
    },
  };
}

/** Picks the best supported locale from an Accept-Language header. */
export function negotiateLocale(header: string | undefined, supported: readonly string[], fallback: string): string {
  if (!header) return fallback;
  const wanted = header
    .split(",")
    .map((part) => {
      const [tag = "", ...parameters] = part.trim().split(";");
      const parameter = parameters.find((value) => /^\s*q\s*=/i.test(value));
      const value = parameter?.split("=")[1]?.trim();
      const quality = value === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
      return { tag: tag.trim().toLowerCase(), quality };
    })
    .filter(({ quality }) => quality > 0)
    .sort((left, right) => right.quality - left.quality);
  for (const { tag } of wanted) {
    const exact = supported.find((locale) => locale.toLowerCase() === tag);
    if (exact) return exact;
    const language = supported.find((locale) => locale.toLowerCase().split("-")[0] === tag.split("-")[0]);
    if (language) return language;
  }
  return fallback;
}

/** The text for `count` things: `key`, or `key.one` for exactly one; `{count}` is `count`. */
export const plural = (
  t: Translator,
  key: string,
  count: number,
  params?: Readonly<Record<string, string | number>>,
): string => t.t(count === 1 ? `${key}.one` : key, { count, ...params });

/** Names in a display language ICU lacks, which otherwise come in the language it is formatted as. */
const LANGUAGE_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  mwl: { "pt-PT": "pertués", en: "anglés", ia: "interlingua" },
};

/** Human-readable language names; the stored language tag stays unchanged. */
export function languageName(language: string, displayLocale: string): string {
  // Names ICU does not know, written as their speakers write them.
  if (language === "mwl") return "Mirandés";
  if (language === "isv") return "Medžuslovjansky";
  const own = LANGUAGE_NAMES[displayLocale]?.[language];
  if (own) return own;
  try {
    return new Intl.DisplayNames([formatLocale(displayLocale)], { type: "language" }).of(language) ?? language;
  } catch {
    return language;
  }
}

/**
 * Languages an author may add as petition translations besides the site's own: the EU's official
 * languages, Portugal's Mirandese and widely spoken community languages. Canonical BCP 47 tags.
 */
export const TRANSLATION_LANGUAGES = [
  "ar",
  "bg",
  "bn",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "eu",
  "fa",
  "fi",
  "fr",
  "ga",
  "gl",
  "hi",
  "hr",
  "hu",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "mt",
  "mwl",
  "ne",
  "nl",
  "pa",
  "pl",
  "pt-BR",
  "pt-PT",
  "ro",
  "ru",
  "sk",
  "sl",
  "sv",
  "sw",
  "tr",
  "uk",
  "ur",
  "zh",
] as const;

/** Whether a translation key is a canonical BCP 47 language tag (so it is safe as `lang` and `?text=`). */
export function isLanguageTag(tag: string): boolean {
  try {
    return Intl.getCanonicalLocales(tag)[0] === tag;
  } catch {
    return false;
  }
}
