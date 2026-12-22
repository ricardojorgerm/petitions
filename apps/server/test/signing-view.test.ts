// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator, type FieldDefinition, type PetitionDocument } from "@petitions/core";
import { fieldInputs } from "@petitions/rendering";
import { brandCss } from "../src/brand-css.ts";
import { createView } from "../src/views/create.ts";
import { confirmView, signView } from "../src/views/signing.ts";
import { stepBars } from "../src/views/steps.ts";

const messages = JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")) as Record<
  string,
  string
>;
const t = createTranslator("en", messages);
const field = (overrides: Partial<FieldDefinition>): FieldDefinition => ({
  id: "x",
  type: "text",
  label: { en: "Field" },
  required: false,
  validators: [],
  reviewRole: "none",
  privacyClass: "identity",
  retention: "until-purge",
  ...overrides,
});
const describedBy = (markup: string, tag: string) =>
  new RegExp(`<${tag}[^>]*aria-describedby="f-x-status"`).test(markup);

const document = {
  locale: "pt-PT",
  title: "Título original",
  summary: "Resumo original",
  recipient: { name: "Câmara Municipal" },
  translations: { en: { title: "Translated title", summary: "Translated summary", sections: [] } },
  signerFields: [field({ id: "name" })],
  authorDetails: { name: "Autora", description: "" },
} as unknown as PetitionDocument;
const page = signView(t, document, "uma-peticao", "Autora", "https://example.test", false, "en").value;

describe("the signing form", () => {
  it("posts if its script never runs, so typed details never go into an address", () => {
    expect(page).toMatch(/<form id="record-form" method="post"/);
  });

  it("shares the title in the page's language", () => {
    expect(page).toContain('data-title="Translated title"');
  });

  it("hides the save-details choice and its help inside Learn more on guest petitions", () => {
    const guestPage = signView(t, document, "uma-peticao", "Autora", "https://example.test", true, "en").value;
    expect(guestPage).toContain('class="check save-details hidden"');
    expect(guestPage).toContain('class="small save-details-help hidden" id="save-details-help"');
    expect(page).toContain('class="check save-details"');
    expect(page).toContain('class="small save-details-help" id="save-details-help"');
  });
});

describe("a flow's steps", () => {
  const editor = (steps?: ReturnType<typeof stepBars>) =>
    createView(t, {
      catalog: [],
      defaultFieldIds: [],
      recipients: [],
      locales: ["en"],
      guidePath: "/guide",
      undertakingText: "",
      allowCustomFields: true,
      siteAllowsGuestSignatures: false,
      ...(steps && { steps }),
    }).value;
  const steps = (page: string) =>
    (/<ol\s+class="steps[^"]*"[\s\S]*?<\/ol>/.exec(page)?.[0] ?? "").replace(/\s+/g, " ").replace(/ >/g, ">");
  const items = (list: string) => [...list.matchAll(/<li ([^>]*)>([\s\S]*?)<\/li>/g)];
  const words = (markup: string) => markup.replace(/<[^>]+>/g, "");

  it("are a list of every step unless the site sets one line, and the signing page then has none", () => {
    const list = steps(editor());
    expect(list).toMatch(/^<ol class="steps" role="list" id="editor-steps" aria-label="Steps">/);
    expect(items(list).map((item) => words(item[2]!))).toEqual([
      "Step 1 of 6: 1 · Text",
      "Step 2 of 6: 2 · Details",
      "Step 3 of 6: 3 · Signer details",
      "Step 4 of 6: 4 · Author",
      "Step 5 of 6: 5 · Review",
      "Step 6 of 6: 6 · Publish",
    ]);
    expect(steps(editor(stepBars("list")))).toBe(list);
    expect(steps(confirmView(t).value)).toBe(steps(confirmView(t, "", stepBars("list")).value));
    expect(steps(page)).toBe("");
  });

  it("as one line name the step as “Step 1 of 6 · Text”, in the same list with the same step marked current", () => {
    const compact = stepBars("compact");
    const [list, line] = [steps(editor()), steps(editor(compact))];
    expect(line).toMatch(/^<ol class="steps compact" role="list" id="editor-steps" aria-label="Steps">/);
    expect(items(line).map((item) => words(item[2]!))).toEqual([
      "Step 1 of 6 · 1 · Text",
      "Step 2 of 6 · 2 · Details",
      "Step 3 of 6 · 3 · Signer details",
      "Step 4 of 6 · 4 · Author",
      "Step 5 of 6 · 5 · Review",
      "Step 6 of 6 · 6 · Publish",
    ]);
    // Each step keeps the attributes its page's script and screen readers go by.
    expect(items(line).map((item) => item[1])).toEqual(items(list).map((item) => item[1]));
    const confirm = steps(confirmView(t, "", compact).value);
    expect(items(confirm).map((item) => item[1])).toEqual(items(steps(confirmView(t).value)).map((item) => item[1]));
    expect(items(confirm)[2]![1]).toContain('aria-current="step"');
    expect(words(items(confirm)[2]![2]!)).toBe("Step 3 of 3 · 3 · Confirm");
    // The signing page shows its first step.
    const signing = steps(
      signView(t, document, "uma-peticao", "Autora", "https://example.test", false, "en", "", compact).value,
    );
    expect(items(signing).map((item) => /aria-current="step"/.test(item[1]!))).toEqual([true, false, false]);
    expect(words(items(signing)[0]![2]!)).toBe("Step 1 of 3 · 1 · Details");
  });

  it("show on screen the current step's line alone, without its number, through the site's stylesheet", () => {
    const css = brandCss({}, {}, { stepStyle: "compact" });
    expect(css).toContain(".steps.compact li:not([aria-current]), .steps.compact .step-number { position: absolute;");
    expect(css).toMatch(/\.steps\.compact li\[aria-current\] \.step-of \{[^}]*position: static;/);
    expect(brandCss({}, {})).toBe("");
  });
});

describe("the completion block", () => {
  it("follows the message with a line of thanks on the confirmation page, shown once the signature is received", () => {
    const page = confirmView(t).value;
    expect(page).toMatch(
      /<div class="completion">\s*<p class="notice ok hidden" id="done-message" role="status"><\/p>\s*<p id="done-next">Thank you for adding your voice to this petition\.<\/p>/,
    );
  });
});

describe("signer fields name their hint and status", () => {
  it("a declaration shows whether it is required and has a status line its box names", () => {
    const markup = fieldInputs(t, [field({ type: "declaration" })], "f").value;
    expect(markup).toContain(messages["fields.optional"]);
    expect(markup).toContain('id="f-x-status"');
    expect(describedBy(markup, "input")).toBe(true);
  });

  it("a list names its status line", () => {
    expect(describedBy(fieldInputs(t, [field({ type: "select", options: [] })], "f").value, "select")).toBe(true);
  });

  it("the area button, which takes focus before the picker loads, names the status line", () => {
    const markup = fieldInputs(t, [field({ area: { catalog: "c", level: "parish" } })], "f").value;
    expect(describedBy(markup, "button")).toBe(true);
  });

  it("an address block is an element its script draws, naming what the petition asks for and the status line", () => {
    const markup = fieldInputs(
      t,
      [field({ type: "postalAddress", address: { parts: ["postcode", "town"] } })],
      "f",
    ).value;
    expect(markup).toMatch(/<address-block[^>]*id="f-x"[^>]*aria-describedby="f-x-status"/);
    expect(markup).toContain('data-address="{&quot;parts&quot;:[&quot;postcode&quot;,&quot;town&quot;]}"');
    expect(markup).toContain('id="f-x-status"');
  });
});
