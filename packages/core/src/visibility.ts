// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The one rule for what the public sees, and whether a petition takes signatures, so moderation lives in one place.
 * Moderation is two switches and one removal, separate from the lifecycle:
 * - hidden ("unpublish for review"): not public anywhere; no new signatures; withdrawals accepted; the author keeps
 * access.
 * - signatures blocked: public, with a notice; no new signatures; withdrawals accepted.
 * - removed: not public; nothing accepted. One-way.
 */
import { canSign, signingEnds, type LifecycleFacts } from "./lifecycle.ts";
import { daysBetween, type Day } from "./dates.ts";

/** `uphold`: a person reviewed a hidden petition and keeps it hidden, under the reason they choose. */
export const MODERATION_ACTIONS = ["unpublish", "uphold", "republish", "block", "unblock", "remove"] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** Who takes a moderation action: a person, under a passkey, or an automated check, under none. */
export const MODERATION_ACTORS = ["person", "automated"] as const;
export type ModerationActor = (typeof MODERATION_ACTORS)[number];

/** Public categories; each has a fixed explanation naming the terms clause it relies on. */
export const MODERATION_CATEGORIES = ["hate", "spam", "personal-data", "illegal", "under-review", "other"] as const;
export type ModerationCategory = (typeof MODERATION_CATEGORIES)[number];
/**
 * What automated checks may hide for: clear categories only, never "other" or "under review". Listed, not derived:
 * a browser bundle that uses neither list then drops both.
 */
export const AUTOMATED_CATEGORIES = [
  "hate",
  "spam",
  "personal-data",
  "illegal",
] as const satisfies readonly ModerationCategory[];
export type AutomatedCategory = (typeof AUTOMATED_CATEGORIES)[number];

export interface ModerationState {
  hidden: boolean;
  signaturesBlocked: boolean;
  removedOn: Day | null;
  /** Incremented by every moderation action, so an action built on an older state is refused. */
  revision: number;
}

export const NO_MODERATION: ModerationState = { hidden: false, signaturesBlocked: false, removedOn: null, revision: 0 };

type Moderated = Pick<LifecycleFacts, "state"> & { moderation: ModerationState };

/** Whether a petition's content is gone: removed by the site, or purged at the end of its life. */
export function isErased(petition: Moderated): boolean {
  return Boolean(petition.moderation.removedOn) || petition.state === "purged";
}

/** The state after an action, or undefined when the action does not apply (nothing to change, or removed). */
export function nextModeration(
  state: ModerationState,
  action: ModerationAction,
  day: Day,
): ModerationState | undefined {
  if (state.removedOn) return undefined;
  const next = { ...state, revision: state.revision + 1 };
  switch (action) {
    case "unpublish":
      return state.hidden ? undefined : { ...next, hidden: true };
    case "uphold":
      return state.hidden ? next : undefined;
    case "republish":
      return state.hidden ? { ...next, hidden: false } : undefined;
    case "block":
      return state.signaturesBlocked ? undefined : { ...next, signaturesBlocked: true };
    case "unblock":
      return state.signaturesBlocked ? { ...next, signaturesBlocked: false } : undefined;
    case "remove":
      return { ...next, removedOn: day };
  }
}

/** What visitors of a petition's public addresses are shown. */
export type PublicStatus = "public" | "hidden" | "removed" | "unpublished";

/** A petition that does not exist is as unpublished as a draft. */
export function publicStatus(petition: Moderated | undefined): PublicStatus {
  if (!petition || petition.state === "draft") return "unpublished";
  if (petition.moderation.removedOn) return "removed";
  if (petition.moderation.hidden) return "hidden";
  return "public";
}

export function isPublicPetition(petition: Moderated): boolean {
  return publicStatus(petition) === "public";
}

/** Signing is possible today: the lifecycle allows it and moderation does not stop it. */
export function signingOpen(
  petition: Moderated & Pick<LifecycleFacts, "closesOn" | "adhesionEndsOn">,
  today: Day,
): boolean {
  return isPublicPetition(petition) && !petition.moderation.signaturesBlocked && canSign(petition, today);
}

/** A petition with this many days or fewer left to sign is closing soon. */
export const CLOSING_SOON_DAYS = 7;

/**
 * Where a petition stands for a reader today, worded the same way by a share card and a listing: `blocked` from
 * signing, `open` to it (`soon` when it closes within a week) or `over`; with the last day it can be signed and the
 * days left to it, which are negative once that day has passed.
 */
export interface SigningStanding {
  kind: "blocked" | "open" | "over";
  endsOn: Day;
  daysLeft: number;
  soon: boolean;
}

export function signingStanding(
  petition: Moderated & Pick<LifecycleFacts, "closesOn" | "adhesionEndsOn">,
  today: Day,
): SigningStanding {
  const endsOn = signingEnds(petition);
  const daysLeft = daysBetween(today, endsOn);
  const kind = petition.moderation.signaturesBlocked ? "blocked" : canSign(petition, today) ? "open" : "over";
  return { kind, endsOn, daysLeft, soon: kind === "open" && daysLeft <= CLOSING_SOON_DAYS };
}

/** From publication until its signatures are erased, also while hidden or blocked. */
const holdsSignatures = (petition: Moderated) => petition.state !== "draft" && !isErased(petition);

export const canWithdraw = holdsSignatures;
/** The author may download the list and share it. */
export const canRetrieve = holdsSignatures;
export const canPublishUpdate = (petition: Moderated) => isPublicPetition(petition) && !isErased(petition);
