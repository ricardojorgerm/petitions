// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The petition lifecycle, implemented once here: draft → open → closed → adhesion → archived → purged. Pure functions:
 * given the current facts and a requested transition, the next facts or a typed refusal.
 */
import { addDays, compareDays, daysBetween, isDay, type Day } from "./dates.ts";
import { err, ok, type Result } from "./result.ts";

export const PETITION_STATES = ["draft", "open", "closed", "adhesion", "archived", "purged"] as const;
export type PetitionState = (typeof PETITION_STATES)[number];

export type Operation = "withdraw" | "retrieve";

/** States in which each operation is allowed; signing and extending are decided by `canSign` and the transitions. */
export const ALLOWED_OPERATIONS: Readonly<Record<Operation, readonly PetitionState[]>> = {
  withdraw: ["open", "closed", "adhesion", "archived"],
  retrieve: ["open", "closed", "adhesion", "archived"],
};

export function isAllowed(operation: Operation, state: PetitionState): boolean {
  return ALLOWED_OPERATIONS[operation].includes(state);
}

export interface LifecycleFacts {
  state: PetitionState;
  publishedOn: Day | null;
  closesOn: Day;
  extended: boolean;
  closedOn: Day | null;
  deliveredOn: Day | null;
  admittedOn: Day | null;
  adhesionEndsOn: Day | null;
  archivedOn: Day | null;
  purgedOn: Day | null;
  adhesionDays: number;
  /** Permission fixed by the signed document. */
  reopenAllowed: boolean;
}

export interface LifecyclePolicy {
  maxExtensionDays: number;
  maxOpenDays: number;
  autoArchiveAfterCloseDays: number;
  purgeAfterArchiveDays: number;
}

/** A transition the author signs. */
export type AuthorTransition =
  | { kind: "extend"; closesOn: string }
  | { kind: "reopen"; closesOn: string }
  | { kind: "close" }
  | { kind: "recordDelivery"; deliveredOn: string; admittedOn: string | null };

export type TransitionRequest =
  | { kind: "reopen"; closesOn: Day }
  | { kind: "publish" }
  | { kind: "extend"; closesOn: Day }
  | { kind: "close"; by: "schedule" | "author" } // the schedule also ends adhesion
  | { kind: "recordDelivery"; deliveredOn: Day; admittedOn: Day | null }
  | { kind: "archive"; by: "schedule" }
  | { kind: "purge"; by: "schedule" };

export type TransitionError =
  | "transition-not-allowed"
  | "already-extended"
  | "invalid-date"
  | "extension-too-long"
  | "adhesion-not-configured"
  | "not-due";

export type TransitionOutcome = { changed: boolean; facts: LifecycleFacts };

/**
 * Applies a transition. Repeating an already-applied transition with the
 * same content returns `{ changed: false }` with the current facts (idempotency).
 */
export function applyTransition(
  facts: LifecycleFacts,
  request: TransitionRequest,
  today: Day,
  policy: LifecyclePolicy,
): Result<TransitionOutcome, TransitionError> {
  const unchanged = ok({ changed: false, facts });
  const changed = (next: Partial<LifecycleFacts>) => ok({ changed: true, facts: { ...facts, ...next } });
  switch (request.kind) {
    case "publish":
      if (facts.state === "open" && facts.publishedOn !== null) return unchanged;
      if (facts.state !== "draft") return err("transition-not-allowed");
      if (!isDay(facts.closesOn) || compareDays(facts.closesOn, today) <= 0) return err("invalid-date");
      if (daysBetween(today, facts.closesOn) > policy.maxOpenDays) return err("extension-too-long");
      return changed({ state: "open", publishedOn: today });
    case "reopen":
      if (!facts.reopenAllowed || facts.state !== "closed" || !facts.closedOn) return err("transition-not-allowed");
      if (!isDay(request.closesOn) || !closingDayPassed(facts, today) || compareDays(request.closesOn, today) <= 0)
        return err("invalid-date");
      if (compareDays(request.closesOn, reopenUntil(facts, today, policy)) > 0) return err("extension-too-long");
      return changed({ state: "open", closesOn: request.closesOn });
    case "extend":
      if (!isDay(request.closesOn)) return err("invalid-date");
      if (facts.extended && facts.closesOn === request.closesOn) return unchanged;
      if (facts.state !== "open" || closingDayPassed(facts, today)) return err("transition-not-allowed");
      if (facts.extended) return err("already-extended");
      if (compareDays(request.closesOn, facts.closesOn) <= 0 || compareDays(request.closesOn, today) <= 0) {
        return err("invalid-date");
      }
      if (compareDays(request.closesOn, extendUntil(facts, policy)) > 0) return err("extension-too-long");
      return changed({ closesOn: request.closesOn, extended: true });
    case "close":
      if (facts.state === "open") {
        if (request.by === "schedule" && !closingDayPassed(facts, today)) return err("not-due");
        return changed({ state: "closed", closedOn: facts.reopenAllowed ? (facts.closedOn ?? today) : today });
      }
      if (facts.state === "adhesion") {
        if (request.by === "schedule" && compareDays(today, facts.adhesionEndsOn ?? today) <= 0) return err("not-due");
        return changed({ state: "archived", archivedOn: today });
      }
      if (facts.state === "closed" || facts.state === "archived" || facts.state === "purged") return unchanged;
      return err("transition-not-allowed");
    case "recordDelivery":
      return recordDelivery(facts, request, today);
    case "archive":
      if (facts.state === "archived") return unchanged;
      if (facts.state !== "closed" || facts.closedOn === null) return err("transition-not-allowed");
      if (daysBetween(facts.closedOn, today) < policy.autoArchiveAfterCloseDays) return err("not-due");
      return changed({ state: "archived", archivedOn: today });
    case "purge":
      if (facts.state === "purged") return unchanged;
      if (facts.state !== "archived" || facts.archivedOn === null) return err("transition-not-allowed");
      if (daysBetween(facts.archivedOn, today) < policy.purgeAfterArchiveDays) return err("not-due");
      return changed({ state: "purged", purgedOn: today });
  }
}

/** What the author may do now, with the dates each action takes: the manage page offers exactly these. */
export interface AvailableTransitions {
  /** The new closing day lies after `from` and by `until`. */
  extend?: { from: Day; until: Day };
  close?: true;
  /** The delivery day lies from `from` through `until`; `asksAdmission`: the petition had an adhesion period. */
  recordDelivery?: { from: Day | null; until: Day; asksAdmission: boolean };
  /** The new closing day lies after `from` and by `until`. */
  reopen?: { from: Day; until: Day };
}

export function availableTransitions(facts: LifecycleFacts, today: Day, policy: LifecyclePolicy): AvailableTransitions {
  const extend = { from: facts.closesOn, until: extendUntil(facts, policy) };
  const reopen = { from: today, until: reopenUntil(facts, today, policy) };
  const hasDays = ({ from, until }: { from: Day; until: Day }) => compareDays(from, until) < 0;
  return {
    ...(facts.state === "open" && !facts.extended && !closingDayPassed(facts, today) && hasDays(extend)
      ? { extend }
      : {}),
    ...(facts.state === "open" || facts.state === "adhesion" ? { close: true as const } : {}),
    ...(facts.state === "closed" && !facts.deliveredOn
      ? { recordDelivery: { from: facts.closedOn, until: today, asksAdmission: facts.adhesionDays > 0 } }
      : {}),
    ...(facts.state === "closed" &&
    facts.closedOn &&
    facts.reopenAllowed &&
    closingDayPassed(facts, today) &&
    hasDays(reopen)
      ? { reopen }
      : {}),
  };
}

/** Past its closing day a petition is over, also in the moments before the scheduler closes it. */
function closingDayPassed(facts: Pick<LifecycleFacts, "closesOn">, today: Day): boolean {
  return compareDays(today, facts.closesOn) > 0;
}

/** The last closing day an extension may set. */
const extendUntil = (facts: LifecycleFacts, policy: LifecyclePolicy) =>
  withinRetention(facts, addDays(facts.closesOn, policy.maxExtensionDays), policy);

/** The last closing day a reopening may set. */
const reopenUntil = (facts: LifecycleFacts, today: Day, policy: LifecyclePolicy) =>
  withinRetention(facts, addDays(today, policy.maxOpenDays), policy);

/** A reopened petition keeps its first closing's archive and purge horizon: no new closing day may pass it. */
function withinRetention(facts: LifecycleFacts, day: Day, policy: LifecyclePolicy): Day {
  const last = facts.closedOn && addDays(facts.closedOn, policy.autoArchiveAfterCloseDays - 1);
  return last && compareDays(last, day) < 0 ? last : day;
}

function recordDelivery(
  facts: LifecycleFacts,
  request: Extract<TransitionRequest, { kind: "recordDelivery" }>,
  today: Day,
): Result<TransitionOutcome, TransitionError> {
  if (!isDay(request.deliveredOn) || (request.admittedOn !== null && !isDay(request.admittedOn)))
    return err("invalid-date");
  if (facts.deliveredOn !== null) {
    const same = facts.deliveredOn === request.deliveredOn && facts.admittedOn === request.admittedOn;
    return same ? ok({ changed: false, facts }) : err("transition-not-allowed");
  }
  if (facts.state !== "closed") return err("transition-not-allowed");
  if (
    compareDays(request.deliveredOn, today) > 0 ||
    (facts.closedOn && compareDays(request.deliveredOn, facts.closedOn) < 0)
  ) {
    return err("invalid-date");
  }
  if (request.admittedOn === null) {
    return ok({
      changed: true,
      facts: {
        ...facts,
        state: "archived",
        deliveredOn: request.deliveredOn,
        archivedOn: today,
      },
    });
  }
  if (facts.adhesionDays <= 0) return err("adhesion-not-configured");
  if (compareDays(request.admittedOn, request.deliveredOn) < 0 || compareDays(request.admittedOn, today) > 0) {
    return err("invalid-date");
  }
  const adhesionEndsOn = addDays(request.admittedOn, facts.adhesionDays);
  if (compareDays(adhesionEndsOn, today) < 0) return err("invalid-date");
  return ok({
    changed: true,
    facts: {
      ...facts,
      state: "adhesion",
      deliveredOn: request.deliveredOn,
      admittedOn: request.admittedOn,
      adhesionEndsOn,
    },
  });
}

/** Signing is allowed in `open` up to and including `closesOn`, and in `adhesion` up to and including `adhesionEndsOn`. */
export function canSign(facts: Pick<LifecycleFacts, "state" | "closesOn" | "adhesionEndsOn">, today: Day): boolean {
  if (facts.state === "open") return !closingDayPassed(facts, today);
  if (facts.state === "adhesion") return facts.adhesionEndsOn !== null && compareDays(today, facts.adhesionEndsOn) <= 0;
  return false;
}

/**
 * What closing a petition on `day` sets, for a petition that can still be signed: an open one closes (a reopened
 * one keeps its first close), one in adhesion is archived. Undefined for any other state.
 */
export function closeFactsFor(
  facts: Pick<LifecycleFacts, "state" | "closedOn">,
  day: Day,
): { state: "closed"; closedOn: Day } | { state: "archived"; archivedOn: Day } | undefined {
  if (facts.state === "open") return { state: "closed", closedOn: facts.closedOn ?? day };
  if (facts.state === "adhesion") return { state: "archived", archivedOn: day };
  return undefined;
}

/** The last day it can be signed: the end of adhesion while in adhesion, else the closing day. */
export function signingEnds(facts: Pick<LifecycleFacts, "state" | "closesOn" | "adhesionEndsOn">): Day {
  return facts.state === "adhesion" && facts.adhesionEndsOn ? facts.adhesionEndsOn : facts.closesOn;
}

/** The scheduler's view: which automatic transition, if any, is due today. A petition the site removed has none. */
export function dueTransition(
  facts: LifecycleFacts & { moderation: { removedOn: Day | null } },
  today: Day,
  policy: LifecyclePolicy,
): TransitionRequest | undefined {
  if (facts.moderation.removedOn) return undefined;
  const candidates: TransitionRequest[] = [
    { kind: "close", by: "schedule" },
    { kind: "archive", by: "schedule" },
    { kind: "purge", by: "schedule" },
  ];
  return candidates.find((request) => {
    const outcome = applyTransition(facts, request, today, policy);
    return outcome.ok && outcome.value.changed;
  });
}

/** Days until purge, for the author's warning; undefined when not archived. */
export function daysUntilPurge(facts: LifecycleFacts, today: Day, policy: LifecyclePolicy): number | undefined {
  if (facts.state !== "archived" || facts.archivedOn === null) return undefined;
  return policy.purgeAfterArchiveDays - daysBetween(facts.archivedOn, today);
}

/**
 * The last day withdrawals may still be accepted, as far as it can be known while signing: closing, any
 * adhesion, then archiving and purging. An extension can move it later. A device keeps a guest's withdrawal
 * secret at least this long.
 */
export function withdrawalsAcceptedUntil(
  facts: Pick<LifecycleFacts, "closesOn" | "adhesionDays">,
  policy: Pick<LifecyclePolicy, "autoArchiveAfterCloseDays" | "purgeAfterArchiveDays">,
): Day {
  return addDays(facts.closesOn, facts.adhesionDays + policy.autoArchiveAfterCloseDays + policy.purgeAfterArchiveDays);
}
