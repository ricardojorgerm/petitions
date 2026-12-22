// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The site's own texts (`site.text`): one Markdown file for a language, read and checked once with the settings.
 * `# text` replaces messages by key, `# help.general`, `# help.signers` and `# help.creators` add questions or replace
 * built-in ones, and `# terms` adds clauses.
 */
import type { Messages, SiteConfig } from "@petitions/core";
import { html, markdown, raw, type SafeHtml } from "@petitions/rendering";
import { readConfigFile } from "./brand-files.ts";
import { HELP_FIGURES, type Step } from "./views/help-steps.ts";
import { documentView, HELP_QUESTIONS, type HelpTab, type OwnHelp, type OwnQuestion } from "./views/info.ts";
import { PASSKEY_FIGURES } from "./views/passkey-help.ts";
import { ICON_KEYS, withoutIcons, type IconKey } from "./views/text-icon.ts";

/** A language's own texts; one without a file has the default language's questions and clauses, marked as such. */
export interface LocaleText {
  /** The replaced messages, as everything but a page's content reads them. */
  messages: Messages;
  /** Those that hold the site's small image, as written. */
  marked: Partial<Record<IconKey, string>>;
  help: OwnHelp;
  clauses: SafeHtml | "";
}
export type SiteText = Readonly<Record<string, LocaleText>>;

const FIGURES: Readonly<Record<string, Step["figure"]>> = { ...HELP_FIGURES, ...PASSKEY_FIGURES };
const STEP = /^\d+\. (?:!\[([\w-]+)\] \*\*(.+?)\*\* (.+))?/;
const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort().join(" ");
/** A file's sections, each with its headings and the text under them; `fail` refuses a line that is in neither. */
function sections(source: string, fail: (where: string, problem: string) => never) {
  const found = new Map<string, Map<string, string>>();
  let entries: Map<string, string> | undefined;
  let heading: string | undefined;
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    const [, level, name] = /^(##?) +(.+?)\s*$/.exec(line) ?? [];
    const into = level === "#" ? found : entries;
    if (name && into?.has(name)) fail(line, "is there twice");
    if (level === "#") found.set(name!, (entries = new Map()));
    else if (name) (entries ?? fail(line, "is outside a section")).set(name, "");
    else if (heading !== undefined) entries!.set(heading, `${entries!.get(heading)}${line}\n`);
    else if (line.trim()) fail(line, "is outside a heading");
    if (name) heading = level === "#" ? undefined : name;
  }
  return found;
}

/**
 * The texts of every language `site` offers, read from `directory` (config/) and checked against the built-in
 * `catalogs`; throws, naming the setting, the file and the heading, for one the site cannot show.
 */
export function readSiteText(
  site: Pick<SiteConfig["site"], "text" | "locales" | "defaultLocale" | "icon">,
  directory: string,
  catalogs: Readonly<Record<string, Messages>>,
): SiteText {
  const read = (locale: string, path: string): LocaleText => {
    const fail = (where: string, problem: string): never => {
      throw new Error(`site.text: ${path}, ${where}: ${problem}`);
    };
    if (!site.locales.includes(locale)) throw new Error(`site.text: ${locale} is not one of site.locales`);
    const messages: Record<string, string> = {};
    const marked: LocaleText["marked"] = {};
    const replaced: Record<string, OwnQuestion> = {};
    const added: Record<HelpTab, OwnQuestion[]> = { general: [], signers: [], creators: [] };
    const clauses: string[] = [];
    type Refuse = (problem: string) => never;
    const prose = (written: string, refuse: Refuse) =>
      written.includes("![") ? refuse("an image fits only in a text of # text, a drawing only in a step") : written;
    const message = (key: string, value: string, refuse: Refuse) => {
      const builtIn = catalogs[locale]![key] ?? refuse("no message has this key");
      if (placeholders(value) !== placeholders(builtIn))
        refuse(`needs the placeholders of the built-in text (${placeholders(builtIn) || "none"})`);
      const plain = withoutIcons(value);
      if (plain.includes("![")) refuse("an image is written ![name], one word");
      if (plain !== value) {
        if (!ICON_KEYS.includes(key as IconKey)) refuse(`only these texts can show an image: ${ICON_KEYS.join(", ")}`);
        if (!site.icon) refuse("an image in a text needs site.icon");
        marked[key as IconKey] = value;
      }
      messages[key] = plain;
    };
    const question = (tab: HelpTab) => (heading: string, body: string, refuse: Refuse) => {
      const [, title, id, steps] = /^(.*?)(?: \{#(.+?)\})?( \{steps\})?$/.exec(heading)!;
      if (id && !HELP_QUESTIONS[tab].includes(id))
        refuse(`no built-in question of this tab has this id (${HELP_QUESTIONS[tab].join(", ")})`);
      const blocks = body.split(/\n{2,}/);
      const at = steps ? blocks.findIndex((block) => block.split("\n").every((line) => STEP.test(line))) : -1;
      if (steps && at < 0) refuse("{steps} needs a numbered list");
      const list = (blocks[at]?.split("\n") ?? []).map((line): Step => {
        const [, drawing, stepTitle, text] = STEP.exec(line) ?? [];
        if (!text) refuse(`a step is written "1. ![drawing] **Title.** Text": ${line}`);
        const figure =
          FIGURES[drawing!] ?? refuse(`no drawing is named ${drawing} (${Object.keys(FIGURES).join(", ")})`);
        return { figure, title: stepTitle!, text: text! };
      });
      const [before, after] = [blocks.slice(0, Math.max(at, 0)), blocks.slice(at + 1)].map((part) =>
        raw(markdown(prose(part.join("\n\n"), refuse))),
      );
      const own: OwnQuestion = {
        id:
          id ??
          `faq-${title!
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu)
            ?.join("-")}`,
        title: title!,
        answer: at < 0 ? [after!] : [before!, list, after!],
      };
      if ([...Object.values(added).flat(), ...Object.values(replaced)].some((one) => one.id === own.id))
        refuse("is there twice");
      if (id) replaced[id] = own;
      else added[tab].push(own);
    };
    const handlers: Record<string, (heading: string, body: string, refuse: Refuse) => void> = {
      text: message,
      "help.general": question("general"),
      "help.signers": question("signers"),
      "help.creators": question("creators"),
      terms: (heading, body, refuse) => clauses.push(`## ${heading}\n${prose(body, refuse)}`),
    };
    for (const [section, entries] of sections(readConfigFile("text", directory, path).toString(), fail)) {
      const handle = handlers[section] ?? fail(`# ${section}`, `the sections are ${Object.keys(handlers).join(", ")}`);
      for (const [heading, body] of entries) {
        const refuse = (problem: string) => fail(`## ${heading}`, problem);
        handle(heading, body.trim() || refuse("has no text"), refuse);
      }
    }
    const terms = clauses.length ? documentView(clauses.join("\n")) : "";
    return { messages, marked, help: { replaced, added }, clauses: terms };
  };
  const own = Object.fromEntries(Object.entries(site.text ?? {}).map(([locale, path]) => [locale, read(locale, path)]));
  const shared = own[site.defaultLocale];
  const fallback = shared && {
    messages: {},
    marked: {},
    help: { replaced: {}, added: shared.help.added, lang: site.defaultLocale },
    clauses: shared.clauses && html`<div lang="${site.defaultLocale}">${shared.clauses}</div>`,
  };
  return Object.fromEntries(
    site.locales.flatMap((locale) => {
      const text = own[locale] ?? fallback;
      return text ? [[locale, text]] : [];
    }),
  );
}
