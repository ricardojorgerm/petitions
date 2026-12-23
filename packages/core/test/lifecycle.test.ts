// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  addDays,
  applyTransition,
  availableTransitions,
  canSign,
  daysUntilPurge,
  dueTransition,
  NO_MODERATION,
  signingStanding,
  type LifecycleFacts,
  type LifecyclePolicy,
  type TransitionRequest,
} from "../src/index.ts";

const policy: LifecyclePolicy = {
  maxExtensionDays: 90,
  maxOpenDays: 365,
  autoArchiveAfterCloseDays: 90,
  purgeAfterArchiveDays: 180,
};
const draft = (adhesionDays = 30, closesOn = "2026-11-30"): LifecycleFacts => ({
  state: "draft",
  publishedOn: null,
  closesOn,
  extended: false,
  closedOn: null,
  deliveredOn: null,
  admittedOn: null,
  adhesionEndsOn: null,
  archivedOn: null,
  purgedOn: null,
  adhesionDays,
  reopenAllowed: false,
});

/** Allowed edges from the transitions table. */
const EDGES = new Set([
  "draft>open",
  "open>open",
  "open>closed",
  "closed>adhesion",
  "adhesion>archived",
  "closed>archived",
  "archived>purged",
]);

describe("lifecycle tables", () => {
  it("random transition sequences only follow table edges, never reopen, and are idempotent", () => {
    const request = fc.oneof(
      fc.constant<TransitionRequest>({ kind: "publish" }),
      fc.integer({ min: -5, max: 120 }).map<TransitionRequest>((days) => ({
        kind: "extend",
        closesOn: addDays("2026-11-30", days),
      })),
      fc.constantFrom<TransitionRequest>({ kind: "close", by: "author" }, { kind: "close", by: "schedule" }),
      fc.boolean().map<TransitionRequest>((admitted) => ({
        kind: "recordDelivery",
        deliveredOn: "2027-01-10",
        admittedOn: admitted ? "2027-01-12" : null,
      })),
      fc.constant<TransitionRequest>({ kind: "archive", by: "schedule" }),
      fc.constant<TransitionRequest>({ kind: "purge", by: "schedule" }),
    );
    const step = fc.record({
      request,
      advance: fc.integer({ min: 0, max: 120 }),
    });
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 60 }), fc.array(step, { maxLength: 25 }), (adhesionDays, steps) => {
        let facts = draft(adhesionDays);
        let day = "2026-10-25";
        let extensions = 0;
        let everPublished = false;
        for (const { request: next, advance } of steps) {
          day = addDays(day, advance);
          const before = facts;
          const outcome = applyTransition(facts, next, day, policy);
          if (!outcome.ok) {
            continue;
          }
          facts = outcome.value.facts;
          if (outcome.value.changed) {
            if (before.state !== facts.state || next.kind === "extend")
              expect(EDGES.has(`${before.state}>${facts.state}`)).toBe(true);
            if (next.kind === "extend") extensions++;
            // Repeating the same request immediately changes nothing.
            const repeat = applyTransition(facts, next, day, policy);
            if (repeat.ok) expect(repeat.value.changed && next.kind !== "close").toBe(false);
          }
          if (facts.state !== "draft") everPublished = true;
          if (everPublished) expect(facts.state).not.toBe("draft");
          expect(extensions).toBeLessThanOrEqual(1);
          if (facts.state === "adhesion") {
            expect(facts.adhesionDays).toBeGreaterThan(0);
            expect(facts.adhesionEndsOn).toBe(addDays(facts.admittedOn!, facts.adhesionDays));
          }
        }
      }),
      { numRuns: 400 },
    );
  });
});

describe("transition rules", () => {
  const open = (): LifecycleFacts => {
    const result = applyTransition(draft(), { kind: "publish" }, "2026-10-25", policy);
    if (!result.ok) throw new Error(result.error);
    return result.value.facts;
  };

  it("P1 publish requires a future closing date within the maximum", () => {
    expect(open().state).toBe("open");
    expect(applyTransition(draft(30, "2026-10-25"), { kind: "publish" }, "2026-10-25", policy)).toEqual({
      ok: false,
      error: "invalid-date",
    });
    expect(applyTransition(draft(30, "2028-01-01"), { kind: "publish" }, "2026-10-25", policy)).toEqual({
      ok: false,
      error: "extension-too-long",
    });
    expect(applyTransition(open(), { kind: "publish" }, "2026-10-26", policy)).toEqual({
      ok: true,
      value: { changed: false, facts: open() },
    });
    expect(applyTransition({ ...open(), state: "closed" }, { kind: "publish" }, "2026-10-26", policy)).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
  });

  it("P3 extend: once, later, within the maximum", () => {
    expect(applyTransition(open(), { kind: "extend", closesOn: "2026-11-29" }, "2026-10-26", policy)).toEqual({
      ok: false,
      error: "invalid-date",
    });
    expect(applyTransition(open(), { kind: "extend", closesOn: "2027-06-01" }, "2026-10-26", policy)).toEqual({
      ok: false,
      error: "extension-too-long",
    });
    const extended = applyTransition(open(), { kind: "extend", closesOn: "2026-12-15" }, "2026-10-26", policy);
    expect(extended.ok && extended.value.facts.extended).toBe(true);
    if (!extended.ok) return;
    expect(
      applyTransition(extended.value.facts, { kind: "extend", closesOn: "2026-12-20" }, "2026-10-26", policy),
    ).toEqual({ ok: false, error: "already-extended" });
    expect(
      applyTransition({ ...open(), state: "closed" }, { kind: "extend", closesOn: "2026-12-20" }, "2026-10-26", policy),
    ).toEqual({ ok: false, error: "transition-not-allowed" });
    // The closing day is over and the scheduler has not closed the petition yet: it is over all the same.
    const lastDay = open().closesOn;
    const later = { kind: "extend", closesOn: addDays(lastDay, 10) } as const;
    expect(applyTransition(open(), later, lastDay, policy)).toMatchObject({ ok: true });
    expect(applyTransition(open(), later, addDays(lastDay, 1), policy)).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
  });

  it("P4/P6 closing, P5/P7 delivery, P8 purge", () => {
    expect(applyTransition(open(), { kind: "close", by: "schedule" }, "2026-11-30", policy)).toEqual({
      ok: false,
      error: "not-due",
    });
    const closed = applyTransition(open(), { kind: "close", by: "schedule" }, "2026-12-01", policy);
    if (!closed.ok) throw new Error();
    const facts = closed.value.facts;
    expect(applyTransition(draft(), { kind: "close", by: "author" }, "2026-12-01", policy)).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
    expect(
      applyTransition(
        facts,
        { kind: "recordDelivery", deliveredOn: "2026-12-05", admittedOn: null },
        "2026-12-01",
        policy,
      ),
    ).toEqual({ ok: false, error: "invalid-date" });
    expect(
      applyTransition(
        facts,
        { kind: "recordDelivery", deliveredOn: "2026-11-01", admittedOn: null },
        "2026-12-01",
        policy,
      ),
    ).toEqual({ ok: false, error: "invalid-date" });
    expect(
      applyTransition(
        facts,
        {
          kind: "recordDelivery",
          deliveredOn: "2026-12-01",
          admittedOn: "2026-11-30",
        },
        "2026-12-01",
        policy,
      ),
    ).toEqual({ ok: false, error: "invalid-date" });
    expect(
      applyTransition(
        facts,
        {
          kind: "recordDelivery",
          deliveredOn: "2026-12-01",
          admittedOn: "2026-10-01",
        },
        "2027-12-01",
        policy,
      ),
    ).toEqual({ ok: false, error: "invalid-date" });
    expect(
      applyTransition(
        { ...facts, state: "open" },
        { kind: "recordDelivery", deliveredOn: "2026-12-01", admittedOn: null },
        "2026-12-01",
        policy,
      ),
    ).toEqual({ ok: false, error: "transition-not-allowed" });
    const adhesion = applyTransition(
      facts,
      {
        kind: "recordDelivery",
        deliveredOn: "2026-12-01",
        admittedOn: "2026-12-01",
      },
      "2026-12-01",
      policy,
    );
    if (!adhesion.ok) throw new Error();
    expect(canSign(adhesion.value.facts, "2026-12-31")).toBe(true);
    expect(canSign(adhesion.value.facts, "2027-01-01")).toBe(false);
    expect(
      applyTransition(
        adhesion.value.facts,
        { kind: "recordDelivery", deliveredOn: "2026-12-02", admittedOn: null },
        "2026-12-03",
        policy,
      ),
    ).toEqual({ ok: false, error: "transition-not-allowed" });
    expect(applyTransition(adhesion.value.facts, { kind: "close", by: "schedule" }, "2026-12-31", policy)).toEqual({
      ok: false,
      error: "not-due",
    });
    const archived = applyTransition(adhesion.value.facts, { kind: "close", by: "author" }, "2026-12-10", policy);
    if (!archived.ok) throw new Error();
    expect(archived.value.facts.state).toBe("archived");
    expect(daysUntilPurge(archived.value.facts, "2027-05-09", policy)).toBe(30);
    expect(daysUntilPurge(facts, "2027-05-09", policy)).toBeUndefined();
    expect(applyTransition(archived.value.facts, { kind: "purge", by: "schedule" }, "2027-06-07", policy)).toEqual({
      ok: false,
      error: "not-due",
    });
    expect(applyTransition(facts, { kind: "purge", by: "schedule" }, "2030-01-01", policy)).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
    expect(applyTransition(facts, { kind: "archive", by: "schedule" }, "2027-02-28", policy)).toEqual({
      ok: false,
      error: "not-due",
    });
    expect(applyTransition(open(), { kind: "archive", by: "schedule" }, "2027-02-28", policy)).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
    const kept = { removedOn: null };
    expect(dueTransition({ ...facts, moderation: kept }, "2027-03-01", policy)).toEqual({
      kind: "archive",
      by: "schedule",
    });
    expect(dueTransition({ ...facts, moderation: { removedOn: "2026-12-01" } }, "2027-03-01", policy)).toBeUndefined();
    expect(dueTransition({ ...open(), moderation: kept }, "2026-11-01", policy)).toBeUndefined();
    expect(canSign({ state: "adhesion", closesOn: "2026-01-01", adhesionEndsOn: null }, "2026-01-01")).toBe(false);
    expect(canSign({ state: "closed", closesOn: "2026-01-01", adhesionEndsOn: null }, "2025-01-01")).toBe(false);
  });
});

it("rejects impossible calendar days in author transitions", () => {
  const open = { ...draft(), state: "open" as const, publishedOn: "2026-01-01" };
  const closed = { ...open, state: "closed" as const, closedOn: "2026-02-01" };
  const attempts: [LifecycleFacts, TransitionRequest][] = [
    [draft(30, "2026-02-30"), { kind: "publish" }],
    [open, { kind: "extend", closesOn: "2026-12-32" }],
    [closed, { kind: "recordDelivery", deliveredOn: "2026-02-30", admittedOn: null }],
    [closed, { kind: "recordDelivery", deliveredOn: "2026-02-10", admittedOn: "2026-02-30" }],
  ];
  for (const [facts, request] of attempts)
    expect(applyTransition(facts, request, "2026-03-01", policy)).toEqual({ ok: false, error: "invalid-date" });
});

describe("available transitions", () => {
  const accepted = (facts: LifecycleFacts, request: TransitionRequest, today: string) =>
    applyTransition(facts, request, today, policy).ok;

  it("offers an open petition's extension and close, each accepted at both ends of the dates offered", () => {
    const open: LifecycleFacts = { ...draft(0, "2026-11-30"), state: "open", publishedOn: "2026-10-01" };
    const { extend, close, recordDelivery, reopen } = availableTransitions(open, "2026-11-01", policy);
    expect(close).toBe(true);
    expect([recordDelivery, reopen]).toEqual([undefined, undefined]);
    expect(extend).toEqual({ from: "2026-11-30", until: addDays("2026-11-30", policy.maxExtensionDays) });
    expect(accepted(open, { kind: "extend", closesOn: addDays(extend!.from, 1) }, "2026-11-01")).toBe(true);
    expect(accepted(open, { kind: "extend", closesOn: extend!.until }, "2026-11-01")).toBe(true);
    expect(accepted(open, { kind: "close", by: "author" }, "2026-11-01")).toBe(true);
    expect(availableTransitions({ ...open, extended: true }, "2026-11-01", policy).extend).toBeUndefined();
  });

  it("offers a closed petition's reopening only while the author allowed it and its first close allows a new day", () => {
    const closed: LifecycleFacts = {
      ...draft(0, "2026-11-30"),
      state: "closed",
      publishedOn: "2026-10-01",
      closedOn: "2026-12-01",
      reopenAllowed: true,
    };
    const today = "2026-12-10";
    const { reopen, recordDelivery, close } = availableTransitions(closed, today, policy);
    expect(close).toBeUndefined();
    expect(recordDelivery).toEqual({ from: "2026-12-01", until: today, asksAdmission: false });
    expect(reopen).toEqual({ from: today, until: addDays("2026-12-01", policy.autoArchiveAfterCloseDays - 1) });
    expect(accepted(closed, { kind: "reopen", closesOn: addDays(today, 1) }, today)).toBe(true);
    expect(accepted(closed, { kind: "reopen", closesOn: reopen!.until }, today)).toBe(true);
    expect(availableTransitions({ ...closed, reopenAllowed: false }, today, policy).reopen).toBeUndefined();
    expect(availableTransitions(closed, reopen!.until, policy).reopen).toBeUndefined();

    // Reopening keeps the first closing's data-deletion horizon, and rejects past/excessive dates or disallowed states.
    const reopened = applyTransition(closed, { kind: "reopen", closesOn: "2027-01-10" }, today, policy);
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.value.facts).toMatchObject({ state: "open", closesOn: "2027-01-10", closedOn: "2026-12-01" });
    expect(canSign(reopened.value.facts, "2027-01-05")).toBe(true);
    expect(
      applyTransition(reopened.value.facts, { kind: "extend", closesOn: "2027-03-01" }, "2026-12-20", policy),
    ).toEqual({
      ok: false,
      error: "extension-too-long",
    });
    expect(
      applyTransition(reopened.value.facts, { kind: "extend", closesOn: "2027-02-28" }, "2026-12-20", policy).ok,
    ).toBe(true);
    const reclosed = applyTransition(reopened.value.facts, { kind: "close", by: "schedule" }, "2027-01-11", policy);
    expect(reclosed.ok && reclosed.value.facts.closedOn).toBe("2026-12-01");
    for (const facts of [
      { ...closed, reopenAllowed: false },
      { ...closed, state: "archived" as const },
      { ...closed, state: "purged" as const },
    ])
      expect(applyTransition(facts, { kind: "reopen", closesOn: "2027-01-10" }, today, policy).ok).toBe(false);
    for (const date of ["2026-12-09", "2026-02-30", "2027-05-01"])
      expect(applyTransition(closed, { kind: "reopen", closesOn: date }, today, policy).ok).toBe(false);
  });
});

describe("signingStanding", () => {
  const open = { ...draft(), state: "open" as const, closesOn: "2026-12-10", moderation: NO_MODERATION };

  it("says open with the days left, and soon within a week of the last day", () => {
    expect(signingStanding(open, "2026-12-01")).toEqual({
      kind: "open",
      endsOn: "2026-12-10",
      daysLeft: 9,
      soon: false,
    });
    expect(signingStanding(open, "2026-12-03")).toMatchObject({ kind: "open", daysLeft: 7, soon: true });
    expect(signingStanding(open, "2026-12-10")).toMatchObject({ kind: "open", daysLeft: 0, soon: true });
  });

  it("says over once the last day has passed, and blocked before anything else", () => {
    expect(signingStanding(open, "2026-12-11")).toMatchObject({ kind: "over", daysLeft: -1, soon: false });
    const blocked = { ...open, moderation: { ...NO_MODERATION, signaturesBlocked: true } };
    expect(signingStanding(blocked, "2026-12-11").kind).toBe("blocked");
    expect(signingStanding(blocked, "2026-12-05")).toMatchObject({ kind: "blocked", soon: false });
  });
});
