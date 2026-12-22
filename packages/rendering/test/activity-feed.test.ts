// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addDays, createTranslator } from "@petitions/core";
import { activityFeed, activityPanel } from "../src/activity-panel.ts";
import { petitionView, type PetitionViewModel } from "../src/petition-view.ts";

/** The page as the server renders it, with the Activity panel. */
const page = (t: Parameters<typeof petitionView>[0], view: PetitionViewModel) =>
  petitionView(t, view, () => activityPanel(t, view));

const messages = JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")) as Record<
  string,
  string
>;
const en = createTranslator("en", messages);
const day = "2026-10-31";
const update = (seq: number, on: string, title: string) => ({
  seq,
  day: on,
  kind: "petition-update",
  content: JSON.stringify({ type: "progress", title, body: "Details.", outcome: null, evidenceUrl: "" }),
});
const model = (overrides: Partial<PetitionViewModel>) =>
  ({
    counts: { received: 0, downloads: 0 },
    milestones: [],
    activity: [],
    history: [],
    currentDay: day,
    publishedOn: addDays(day, -60),
    closedOn: null,
    deliveredOn: null,
    ...overrides,
  }) as PetitionViewModel;

describe("activity feed", () => {
  it("dates each goal by the public day its count was crossed", () => {
    const { entries } = activityFeed(
      model({
        counts: { received: 30, downloads: 0 },
        milestones: [10, 20, 100],
        activity: [
          { day, count: 5 },
          { day: addDays(day, -1), count: 10 },
          { day: addDays(day, -3), count: 15 },
        ],
      }),
    );
    expect(entries.filter((entry) => entry.kind === "goal")).toEqual([
      { kind: "goal", day: addDays(day, -1), target: 20 },
      { kind: "goal", day: addDays(day, -3), target: 10 },
    ]);
  });

  it("lists newest first: events above the same day's signatures, a launch below them", () => {
    const { entries } = activityFeed(
      model({
        counts: { received: 3, downloads: 0 },
        activity: [
          { day, count: 2 },
          { day: addDays(day, -2), count: 1 },
        ],
        history: [update(4, day, "Meeting booked")],
        publishedOn: addDays(day, -2),
      }),
    );
    expect(entries.map((entry) => `${entry.kind}@${entry.day}`)).toEqual([
      `update@${day}`,
      `signed@${day}`,
      `signed@${addDays(day, -2)}`,
      `lifecycle@${addDays(day, -2)}`,
    ]);
    // One line per day, carrying that day's count, never one line per signature.
    expect(entries[1]).toEqual({ kind: "signed", day, count: 2 });
  });

  it("keeps events within the cap when signature days alone would fill it", () => {
    const { entries, signatures } = activityFeed(
      model({
        counts: { received: 40, downloads: 0 },
        activity: Array.from({ length: 20 }, (_, index) => ({ day: addDays(day, -index), count: 2 })),
        history: [update(2, addDays(day, -25), "Delivered to the council")],
      }),
    );
    expect(entries).toHaveLength(12);
    expect(entries.at(-1)).toMatchObject({ kind: "update", title: "Delivered to the council" });
    expect(signatures).toBe(40);
  });

  it("shows an empty state, not a blank panel, when nothing happened in the window", () => {
    const view = model({
      document: { recipient: { name: "R" } } as unknown as PetitionViewModel["document"],
      preview: false,
    });
    expect(activityPanel(en, view).toString()).toContain("No activity in the last 30 days yet.");
  });

  it("leaves out events older than the 30-day window", () => {
    const { entries } = activityFeed(model({ history: [update(1, addDays(day, -30), "Old news")] }));
    expect(entries).toEqual([]);
  });

  it("renders event rows under an Activity heading, linking updates to their post", () => {
    const out = page(
      en,
      model({
        document: {
          authorDetails: { name: "Author", description: "", contact: "author@example.org" },
          locale: "en",
          title: "T",
          summary: "S",
          translations: {},
          sections: [],
          signerFields: [],
          recipient: { name: "R" },
          undertaking: { version: 1 },
        } as unknown as PetitionViewModel["document"],
        slug: "t",
        versionHashHex: "00",
        state: "open",
        closesOn: addDays(day, 30),
        signable: true,
        author: { displayName: null, handle: null, accountId: "a".repeat(16) },
        preview: false,
        reviewed: null,
        counts: { received: 1, downloads: 0 },
        activity: [{ day, count: 1 }],
        history: [update(3, day, "Meeting booked")],
      }),
    ).value.replace(/\s+/g, " ");
    expect(out).toContain('<h2 id="activity-title">Activity</h2>');
    // One Activity heading on the page, whatever the screen size.
    expect(out.match(/>Activity<\/h2>/g)).toHaveLength(1);
    expect(out).toMatch(/<svg class="icon"[^>]*aria-hidden="true"[^>]*>.*?<\/svg> News from the author:/);
    expect(out).toContain("1 signature received");
    expect(out).toContain('<a class="activity-event activity-update" href="#update-3" lang="en" >Meeting booked</a >');
  });

  it("celebrates won outcomes and reports a refusal plainly", () => {
    const outcome = (seq: number, title: string, result: string) => ({
      seq,
      day,
      kind: "petition-update",
      content: JSON.stringify({ type: "outcome", title, body: "Details.", outcome: result, evidenceUrl: "" }),
    });
    const out = page(
      en,
      model({
        document: {
          authorDetails: { name: "Author", description: "", contact: "author@example.org" },
          locale: "en",
          title: "T",
          summary: "S",
          translations: {},
          sections: [],
          signerFields: [],
          recipient: { name: "R" },
          undertaking: { version: 1 },
        } as unknown as PetitionViewModel["document"],
        slug: "t",
        versionHashHex: "00",
        state: "closed",
        closesOn: day,
        signable: false,
        author: { displayName: null, handle: null, accountId: "a".repeat(16) },
        preview: false,
        reviewed: null,
        history: [outcome(5, "The council approved the plan", "won"), outcome(6, "The second request", "not-adopted")],
      }),
    ).value.replace(/\s+/g, " ");
    expect(out).toMatch(
      /<span class="activity-event activity-celebration" ><svg class="icon"[^>]*>.*?<\/svg> We did it!<\/span >/,
    );
    expect(out).toContain(">The council approved the plan</a >");
    expect(out).toContain(">The request was not adopted: The second request</a >");
    // The win's intro already says it; the feed link does not repeat the outcome label.
    expect(out).not.toContain('href="#update-5" >The request was met');
  });

  it("celebrates goals and gives lifecycle changes a headline", () => {
    const pt = createTranslator(
      "pt-PT",
      JSON.parse(readFileSync(new URL("../../../locales/pt-PT.json", import.meta.url), "utf8")) as Record<
        string,
        string
      >,
    );
    const out = page(
      pt,
      model({
        document: {
          authorDetails: { name: "Author", description: "", contact: "author@example.org" },
          locale: "pt-PT",
          title: "T",
          summary: "S",
          translations: {},
          sections: [],
          signerFields: [],
          recipient: { name: "Câmara Municipal" },
          undertaking: { version: 1 },
        } as unknown as PetitionViewModel["document"],
        slug: "t",
        versionHashHex: "00",
        state: "closed",
        closesOn: day,
        signable: false,
        author: { displayName: null, handle: null, accountId: "a".repeat(16) },
        preview: false,
        reviewed: null,
        counts: { received: 10, downloads: 0 },
        milestones: [10],
        activity: [{ day, count: 10 }],
        publishedOn: day,
        deliveredOn: day,
      }),
    ).value.replace(/\s+/g, " ");
    // Worded like the goal line under the bar, so the two agree.
    expect(out).toMatch(/<\/svg> Objetivo de 10 assinaturas alcançado<\/span/);
    expect(out).toContain("A petição foi lançada");
    expect(out).toContain("A petição foi entregue a Câmara Municipal");
    expect(out).not.toContain(">Publicação<");
  });
});
