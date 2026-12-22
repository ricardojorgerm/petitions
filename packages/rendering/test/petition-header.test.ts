// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator, type PetitionDocument } from "@petitions/core";
import { petitionView, type PetitionViewModel } from "../src/petition-view.ts";

const en = createTranslator(
  "en",
  JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")) as Record<string, string>,
);
// Only what the page reads from a document.
const document = {
  locale: "en",
  title: "More trees",
  summary: "More shade in the neighbourhood.",
  sections: [{ id: "one", title: "The request", body: "Plant trees." }],
  translations: {},
  recipient: { name: "City Council" },
  authorDetails: { name: "Example Author" },
  signerFields: [],
  undertaking: { version: "1" },
} as unknown as PetitionDocument;
const model = (identity?: PetitionViewModel["author"]["identity"]): PetitionViewModel => ({
  document,
  slug: "trees",
  versionHashHex: "0".repeat(64),
  state: "open",
  publishedOn: "2026-10-26",
  closesOn: "2026-12-01",
  closedOn: null,
  deliveredOn: null,
  adhesionEndsOn: null,
  signable: true,
  counts: { received: 1, downloads: 0 },
  reviewed: null,
  milestones: [],
  author: { identity, displayName: null, handle: null, accountId: "a".repeat(32) },
  preview: false,
});
/** The visible words of one part of the page. */
const words = (page: string, start: string, end: string) =>
  page
    .slice(page.indexOf(start), page.indexOf(end))
    .replace(/<svg.*?<\/svg>|<[^>]*>/gs, " ")
    .replace(/\s+/g, " ")
    .trim();
const header = (page: string) => words(page, "<h1", "</header>");
const sidePanel = (page: string) => words(page, "<aside", "</aside>");

describe("the petition page's header", () => {
  it("names the recipient and the author under the title, and says the author was not checked", () => {
    const page = petitionView(en, model()).value;
    expect(header(page)).toBe(
      "More trees To: City Council By: Example Author The site has not checked who wrote this petition.",
    );
    expect(sidePanel(page)).not.toContain("Example Author");
  });

  it("marks a verified author as verified, with no warning", () => {
    const page = petitionView(en, model({ name: "Example Association", status: "verified" })).value;
    expect(header(page)).toBe("More trees To: City Council By: Example Association Verified");
  });
});

describe("the petition page's support panel", () => {
  it("offers to sign, share and see the dates in one box, to take a signature back in a second one, then the tour", () => {
    const page = petitionView(en, { ...model(), currentDay: "2026-11-01" }).value;
    expect(sidePanel(page)).toBe(
      "1 signature received Sign Spread the message 30 days left Start: 26 Oct 2026 · End: 1 Dec 2026 Already signed? Withdraw my signature New here? How signing works",
    );
    // Without JavaScript, the tour's link leads to the help page.
    expect(page).toMatch(/<a id="tour-open" href="\/ajuda">New here\? How signing works<\/a>/);
  });

  it("says when the count was last updated under the count, and keeps the fuller sentence further down", () => {
    const counts = { received: 1, downloads: 0, asOf: "2026-11-01T12:15:00.000Z" };
    const page = petitionView(en, { ...model(), counts }).value;
    expect(sidePanel(page)).toContain("1 signature received Last updated 12:15 (UTC). Sign");
    expect(page).toContain("Counts update about every 15 minutes · Last updated 12:15 (UTC).");
  });

  it("says a closing date within a week beside the count, before the actions", () => {
    const page = petitionView(en, { ...model(), currentDay: "2026-11-28" }).value;
    expect(sidePanel(page)).toContain("1 signature received Closes in 3 days Sign Spread the message Start:");
  });

  it("has no second box for a petition whose signatures are gone", () => {
    const page = petitionView(en, { ...model(), state: "purged", signable: false }).value;
    expect(sidePanel(page)).not.toContain("Withdraw");
  });
});
