// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator } from "@petitions/core";
import { html } from "@petitions/rendering";
import { tourDialog } from "../src/views/tour.ts";

const messages = JSON.parse(readFileSync(new URL("../../../locales/pt-PT.json", import.meta.url), "utf8")) as Record<
  string,
  string
>;
const t = createTranslator("pt-PT", messages);
const dialog = (guest: boolean, firstVisit = true) =>
  tourDialog(t, { brand: html`<span class="brand-name">Petições</span>`, guest, firstVisit }).value;
const steps = (markup: string) => markup.split("<section").slice(1);

describe("the welcome tour", () => {
  it("shows the first of its three steps, the others inert, each ending in Skip, the dots and one button", () => {
    const found = steps(dialog(true));
    expect(found).toHaveLength(3);
    expect(found.map((step) => /^[^>]*\binert\b/.test(step))).toEqual([false, true, true]);
    expect(found[0]).toContain("Petições");
    for (const [index, step] of found.entries()) {
      expect(step).toContain(messages["tour.skip"]);
      expect(step.match(/class="(done|current|)"><\/span>/g)?.map((dot) => dot.slice(7, -9))).toEqual(
        ["done", "done", "done"].map((state, at) => (at < index ? state : at === index ? "current" : "")),
      );
    }
    // Next moves on until the last step, whose button closes the dialog.
    expect(found.map((step) => /data-step="(\d)"/.exec(step)?.[1])).toEqual(["1", "2", undefined]);
  });

  it("says signing by email needs no account only where the site takes such signatures", () => {
    expect(steps(dialog(true))[2]).toContain(messages["tour.charge.email"]);
    const off = steps(dialog(false))[2]!;
    expect(off).not.toContain(messages["tour.charge.email"]);
    expect(off).toContain(messages["tour.charge.withdraw"]);
  });

  it("shows on its second step a typed name and that name sealed, the sealed text hidden from assistive tech", () => {
    const found = steps(dialog(true));
    const second = found[1]!;
    expect(second).toContain(messages["aside.example.typed"]);
    expect(second).toContain(messages["aside.example.name"]);
    expect(second).toContain(messages["aside.example.received"]);
    // What a screen reader reads in place of the glyphs, right after them.
    expect(second).toMatch(
      new RegExp(
        `<span[^>]*aria-hidden="true"[^>]*>[^<]+</span\\s*>\\s*<span class="visually-hidden">${messages["aside.example.scrambled"]}</span>`,
      ),
    );
    for (const other of [found[0]!, found[2]!]) expect(other).not.toContain(messages["aside.example.scrambled"]);
  });

  it("opens by itself only where the page asks for it", () => {
    expect(dialog(true, true)).toMatch(/<dialog[^>]*data-first-visit/);
    expect(dialog(true, false)).not.toContain("data-first-visit");
  });
});
