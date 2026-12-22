// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { randomBytes } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import example from "../../../config/site.example.ts";
import { createApp } from "../src/app.ts";
import { readBrandFiles } from "../src/brand-files.ts";
import { buildDependencies, loadLocales } from "../src/dependencies.ts";
import { readSiteText } from "../src/site-text.ts";
import { settingsFromEnvironment } from "../src/start.ts";
import { HELP_QUESTIONS } from "../src/views/info.ts";
import { ICON_KEYS } from "../src/views/text-icon.ts";

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/></svg>`;
const LOCALES = ["pt-PT", "en"];
const catalogs = loadLocales(LOCALES);
const TABS = { general: "geral", signers: "assinantes", creators: "criadores" } as const;
const PAGES = [
  "/",
  "/ajuda",
  "/ajuda?sec=assinantes",
  "/ajuda?sec=criadores",
  "/termos",
  "/conta",
  "/site.webmanifest",
];

describe("the site's own texts", () => {
  let directory: string;
  let harness: TestHarness;
  let files = 0;
  /** The texts of a site whose default language's file is `source`; `site` adds settings. */
  const texts = (source: string, site: { icon?: string; text?: Record<string, string> } = {}) => {
    const file = `text-${files++}.md`;
    writeFileSync(join(directory, file), source);
    return readSiteText(
      { locales: LOCALES, defaultLocale: "pt-PT", icon: "icon.svg", text: { "pt-PT": file }, ...site },
      directory,
      catalogs,
    );
  };
  /** The site with these texts: its dependencies, and a page's HTML. */
  const site = async (text?: ReturnType<typeof texts>) => {
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      brand: readBrandFiles({ icon: "icon.svg", iconDark: "icon-dark.svg" }, directory),
      ...(text && { text }),
    });
    const app = createApp(dependencies);
    return { dependencies, page: async (path: string) => (await app.request(path)).text() };
  };
  /** One of a help page's answers, by its id. */
  const answer = (page: string, id: string) =>
    new RegExp(`<details class="help-topic" id="${id}"[^>]*>.*?</details>`, "s").exec(page)?.[0] ?? "";

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "site-text-"));
    writeFileSync(join(directory, "icon.svg"), ICON);
    writeFileSync(join(directory, "icon-dark.svg"), ICON.replace("<circle", '<circle fill="#fff"'));
    harness = await createHarness({
      site: { ...example.site, name: "Exemplo", locales: LOCALES, menuLocales: LOCALES, defaultLocale: "pt-PT" },
    });
  });
  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true });
    await harness.close();
  });

  it("put a replaced message on the page, in the email and in what a page script reads", async () => {
    const { dependencies, page } = await site(
      texts(
        "# text\n\n## explore.empty.open\nNothing here <yet>\n\n## email.confirm.subject\nYour own subject\n\n## error.network\nNo network at all\n",
      ),
    );
    expect(await page("/")).toContain("Nothing here &lt;yet&gt;");
    expect(dependencies.context.renderConfirmationEmail("https://example.org/c", "signature")).toMatchObject({
      subject: "Your own subject",
      text: expect.stringContaining("Your own subject"),
    });
    expect(/<script type="application\/json" id="page-data">(.*?)<\/script>/s.exec(await page("/conta"))![1]).toContain(
      '"error.network":"No network at all"',
    );
  });

  it("add a question at the end of its tab and a clause after the built-in ones, with nothing of theirs as markup", async () => {
    const { page } = await site(
      texts(
        "# help.signers\n\n## Is it <free>?\nYes, **always**.\n\n- No fee\n\n# terms\n\n## Our <own> clause\nWe plant a tree.\n",
      ),
    );
    const help = await page("/ajuda?sec=assinantes");
    const ids = [...help.matchAll(/<details class="help-topic" id="([^"]+)"/g)].map((found) => found[1]);
    expect(ids).toEqual([...HELP_QUESTIONS.signers, "faq-is-it-free"]);
    const added = answer(help, "faq-is-it-free");
    expect(added).toContain("<h2>Is it &lt;free&gt;?</h2>");
    expect(added).toContain("<p>Yes, <strong>always</strong>.</p>\n<ul><li>No fee</li></ul>");
    const terms = await page("/termos");
    expect(terms).toMatch(/<p>[^<]*<\/p>\s*<h2>Our &lt;own&gt; clause<\/h2>\s*<p>We plant a tree\.<\/p>\s*<\/div>/);
  });

  it("replace any built-in question by its id, which keeps its links", async () => {
    const all = Object.entries(HELP_QUESTIONS)
      .map(
        ([tab, ids]) =>
          `# help.${tab}\n\n${ids.map((id) => `## Own ${id} {#${id}}\nOwn answer to ${id}.`).join("\n\n")}`,
      )
      .join("\n\n");
    const [own, builtIn] = await Promise.all([site(texts(all)), site()]);
    for (const [tab, ids] of Object.entries(HELP_QUESTIONS)) {
      const path = `/ajuda?sec=${TABS[tab as keyof typeof TABS]}`;
      const [page, original] = await Promise.all([own.page(path), builtIn.page(path)]);
      // Every question the page has is one a file can replace.
      expect([...original.matchAll(/<details class="help-topic" id="([^"]+)"/g)].map((found) => found[1])).toEqual(ids);
      for (const id of ids) {
        const replaced = answer(page, id);
        expect(replaced).toContain(`<h2>Own ${id}</h2>`);
        expect(replaced).toContain(`<p>Own answer to ${id}.</p>`);
        const links = (markup: string) => [...markup.matchAll(/<a href="[^"]+"/g)].map(String);
        expect(links(replaced)).toEqual(links(answer(original, id)));
      }
    }
  });

  it("draw a question's numbered list as steps, each with the drawing it names, and the seal in the first", async () => {
    const steps =
      "1. ![post] **Sent.** It goes.\n2. ![envelope] **Open.** It is <open>.\n3. ![phone] **Phone.** Yours.";
    const [own, builtIn] = await Promise.all([
      site(texts(`# help.general\n\n## How it works {#simply} {steps}\nBefore.\n\n${steps}\n\nAfter.\n`)),
      site(),
    ]);
    const figures = (page: string) =>
      [...answer(page, "simply").matchAll(/<li>\s*<svg[^>]*>(.*?)<\/svg>\s*<p>(.*?)<\/p>/gs)].map(
        ([, drawing, text]) => ({
          strokes: drawing!.replace(/<defs>.*?<\/defs>/, ""),
          seal: /<defs>/.test(drawing!),
          text,
        }),
      );
    const [shown, original] = [figures(await own.page("/ajuda")), figures(await builtIn.page("/ajuda"))];
    expect(original).toHaveLength(9);
    expect(shown.map((figure) => figure.text)).toEqual([
      "<strong>Sent.</strong> It goes.",
      "<strong>Open.</strong> It is &lt;open&gt;.",
      "<strong>Phone.</strong> Yours.",
    ]);
    // The third and the first built-in drawings, then one of the passkey help's.
    expect(shown.slice(0, 2).map((figure) => figure.strokes)).toEqual([original[2]!.strokes, original[0]!.strokes]);
    expect(shown[2]!.strokes).not.toBe("");
    expect(shown[0]!.strokes).toContain('<use href="#help-seal"');
    for (const list of [shown, original])
      expect(list.map((figure) => figure.seal)).toEqual(list.map((_, at) => at === 0));
    const page = answer(await own.page("/ajuda"), "simply");
    expect(page).toMatch(/<p>Before\.<\/p><ol class="help-steps"\s+id="simply-steps">.*<\/template><p>After\.<\/p>/s);
  });

  it("show the site's small image before a word, in both themes, only where a text is page content", async () => {
    const marked = ICON_KEYS.map((key, index) => `## ${key}\nWord${index} a ![bird] Bird${index} flies`).join("\n\n");
    const { dependencies, page } = await site(texts(`# text\n\n${marked}\n`));
    const home = await page("/");
    for (const index of ICON_KEYS.keys())
      expect(home).toMatch(
        new RegExp(
          `Word${index} <span class="with-icon">a <img[^>]*class="text-icon"[^>]*src="/icon\\.svg\\?v=[^"]+"[^>]*alt=""[^>]*>` +
            `<img[^>]*class="text-icon on-dark"[^>]*src="/icon-dark\\.svg\\?v=[^"]+"[^>]*>Bird${index}</span> flies`,
        ),
      );
    expect(home).toContain(
      '<meta name="description" content="Crie e assine petições sem que este site saiba quem é." />',
    );
    const stylesheet = /<link rel="stylesheet" href="\/(brand\.css\?v=[^"]+)"/.exec(home)![1]!;
    expect(await page(`/${stylesheet}`)).toMatch(
      /\.with-icon \{ white-space: nowrap; \}\n\.text-icon \{[^}]*height: 1\.4em/,
    );
    // Everything else reads the same texts without the mark.
    expect(dependencies.translator("pt-PT").t("site.tagline")).toBe("Word0 a Bird0 flies");
    const email = dependencies.context.renderConfirmationEmail("https://example.org/c", "signature");
    for (const text of [email.html, email.text, ...(await Promise.all(PAGES.map(page)))])
      expect(text).not.toContain("![");
  });

  it("refuse an image in any other message, and without an icon", () => {
    for (const key of Object.keys(catalogs["pt-PT"]!).filter(
      (key) => !(ICON_KEYS as readonly string[]).includes(key),
    )) {
      const builtIn = catalogs["pt-PT"]![key]!;
      expect(() => texts(`# text\n\n## ${key}\n![bird] ${builtIn}\n`)).toThrow(
        `, ## ${key}: only these texts can show an image: ${ICON_KEYS.join(", ")}`,
      );
    }
    expect(() => texts("# text\n\n## site.tagline\nA ![bird] Bird\n", { icon: undefined! })).toThrow(
      /^site\.text: text-\d+\.md, ## site\.tagline: an image in a text needs site\.icon$/,
    );
  });

  it("show a language without a file its built-in texts, and the default language's questions and clauses as such", async () => {
    const { page } = await site(
      texts(
        "# text\n\n## help.title\nA nossa ajuda\n\n# help.creators\n\n## Quanto custa?\nNada.\n\n# terms\n\n## Árvores\nUma.\n",
      ),
    );
    const [portuguese, english] = await Promise.all([
      page("/ajuda?sec=criadores"),
      page("/ajuda?sec=criadores&lang=en"),
    ]);
    expect(portuguese).toContain("<h1>A nossa ajuda</h1>");
    expect(portuguese).toContain('<details class="help-topic" id="faq-quanto-custa">');
    expect(english).toContain(`<h1>${catalogs["en"]!["help.title"]}</h1>`);
    expect(english).toContain('<details class="help-topic" id="faq-quanto-custa" lang="pt-PT">');
    expect(await page("/termos?lang=en")).toContain('<div lang="pt-PT"><h2>Árvores</h2>\n<p>Uma.</p></div>');
    expect(await page("/termos")).not.toContain('<div lang="pt-PT">');
  });

  it("change nothing of a page whose texts the file leaves alone", async () => {
    const [own, builtIn] = await Promise.all([site(texts("# text\n\n## tour.done\nPronto!\n")), site()]);
    for (const path of ["/ajuda", "/ajuda?sec=assinantes", "/ajuda?sec=criadores", "/termos", "/conta?lang=en"])
      expect(await own.page(path)).toBe(await builtIn.page(path));
  });

  it("are checked with the settings, which name the file and the heading they refuse", async () => {
    const refused = (source: string, problem: RegExp, site?: Parameters<typeof texts>[1]) =>
      expect(() => texts(source, site)).toThrow(problem);
    const at = (where: string, problem: string) => new RegExp(`^site\\.text: text-\\d+\\.md, ${where}: ${problem}`);
    refused("", /^site\.text: cannot read missing\.md \(ENOENT\)/, { text: { "pt-PT": "missing.md" } });
    refused("", /^site\.text: fr is not one of site\.locales/, { text: { fr: "missing.md" } });
    refused(
      "# texts\n\n## help.title\nHelp\n",
      at("# texts", "the sections are text, help\\.general, help\\.signers, help\\.creators, terms"),
    );
    refused("## help.title\nHelp\n", at("## help\\.title", "is outside a section"));
    refused("# text\nHelp\n", at("Help", "is outside a heading"));
    refused("# text\n\n## help.titel\nHelp\n", at("## help\\.titel", "no message has this key"));
    refused("# text\n\n## help.title\n\n## nav.how\nHow\n", at("## help\\.title", "has no text"));
    refused("# text\n\n## help.title\nA\n\n## help.title\nB\n", at("## help\\.title", "is there twice"));
    refused("# terms\n\n## One\nA\n\n# terms\n\n## Two\nB\n", at("# terms", "is there twice"));
    refused("# help.general\n\n## Why?\nA\n\n## Why!\nB\n", at("## Why!", "is there twice"));
    refused(
      "# text\n\n## explore.empty.search\nNothing for {term}\n",
      at("## explore\\.empty\\.search", "needs the placeholders of the built-in text \\(\\{query\\}\\)"),
    );
    refused(
      "# text\n\n## help.title\nHelp for {name}\n",
      at("## help\\.title", "needs the placeholders of the built-in text \\(none\\)"),
    );
    refused(
      "# text\n\n## site.tagline\nA ![small bird] Bird\n",
      at("## site\\.tagline", "an image is written !\\[name\\], one word"),
    );
    refused(
      "# help.signers\n\n## Passkeys {#simply}\nA\n",
      at("## Passkeys \\{#simply\\}", "no built-in question of this tab has this id \\(needAccount, "),
    );
    refused(
      "# help.general\n\n## How {steps}\nNo list.\n",
      at("## How \\{steps\\}", "\\{steps\\} needs a numbered list"),
    );
    refused(
      "# help.general\n\n## How {steps}\n1. ![bird] **A.** B\n",
      at(
        "## How \\{steps\\}",
        "no drawing is named bird \\(envelope, seal, post, list, open, return, pass, mark, device, window, choice, phone, retry\\)",
      ),
    );
    refused(
      "# help.general\n\n## How {steps}\n1. **A.** B\n",
      at(
        "## How \\{steps\\}",
        'a step is written "1\\. !\\[drawing\\] \\*\\*Title\\.\\*\\* Text": 1\\. \\*\\*A\\.\\*\\* B',
      ),
    );
    refused(
      "# help.general\n\n## How\nA ![bird] Bird\n",
      at("## How", "an image fits only in a text of # text, a drawing only in a step"),
    );
    refused(
      "# terms\n\n## Clause\nA ![bird] Bird\n",
      at("## Clause", "an image fits only in a text of # text, a drawing only in a step"),
    );

    const config = join(directory, "site.mjs");
    const file = join(directory, "boot.md");
    writeFileSync(
      config,
      `export default ${JSON.stringify({ ...example, site: { ...example.site, text: { "pt-PT": file } } })};`,
    );
    writeFileSync(file, "# text\n\n## help.titel\nHelp\n");
    const boot = () => settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), CONFIG: config });
    await expect(boot()).rejects.toThrow(/^site\.text: .*boot\.md, ## help\.titel: no message has this key$/);
    writeFileSync(file, "# text\n\n## help.title\nHelp\n");
    expect((await boot()).text?.["pt-PT"]?.messages).toEqual({ "help.title": "Help" });
  });
});
