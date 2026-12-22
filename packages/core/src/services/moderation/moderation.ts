// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Moderation actions: unpublish for review, uphold after review, republish, block and unblock signatures, and remove.
 * Each is checked against the petition's revision, recorded with its private evidence, shown in the change history and
 * logged publicly by category and day. The caller verifies the administrator's passkey assertion; this module takes it
 * as evidence. Removal is one-way and erases the petition's text and signer data, and is recorded in the database
 * with the transaction that erases: restoring a backup older than a removal brings the petition back.
 */
import { canonicalize } from "@petitions/crypto/primitives";
import { err, ok, type Result } from "../../result.ts";
import { MODERATION_EVIDENCE } from "../../change-content.ts";
import { today, type CoreContext } from "../../context.ts";
import type { Day } from "../../dates.ts";
import type { StorageOperations } from "../../ports.ts";
import type { ModerationActionRow, PetitionRow } from "../../rows.ts";
import type { TransparencyPayloads } from "../../transparency.ts";
import {
  AUTOMATED_CATEGORIES,
  MODERATION_ACTIONS,
  MODERATION_CATEGORIES,
  nextModeration,
  type AutomatedCategory,
  type ModerationAction,
  type ModerationCategory,
  type ModerationState,
} from "../../visibility.ts";
import { queueTransparencyEntry } from "../site/logs.ts";
import type { ChallengeClaim } from "../administration/signed-action.ts";

/** Actions that take a category; republish and unblock carry none. */
export const CATEGORY_ACTIONS: readonly ModerationAction[] = ["unpublish", "uphold", "block", "remove"];

export interface ModerationRequest {
  petitionId: string;
  action: ModerationAction;
  category: ModerationCategory | null;
  policyVersion: string;
  expectedRevision: number;
  note: string;
  credentialId: string;
  /** The verified assertion, as JSON. */
  evidence: string;
  /** Set by the administration API, so an exact retry of the same request returns this action's result. */
  nonceHash?: Uint8Array;
  requestHash?: Uint8Array;
  /**
   * Uses the administrator's challenge up in this action's transaction (`signedAdminAction`); a batch's items
   * share the batch's one claim, made before them.
   */
  claim: ChallengeClaim;
}

/**
 * What an action shows publicly, in the petition's change history and in the transparency log. One taken by
 * an automated check says so, to the public and to the author.
 */
export function moderationContent(
  action: Pick<ModerationActionRow, "action" | "category" | "actor">,
): TransparencyPayloads["moderation"] {
  return {
    action: action.action,
    category: action.category,
    ...(action.actor === "automated" && { automated: true as const }),
  };
}
/** The version of the categories' fixed explanations; recorded with each action. */
export const MODERATION_POLICY_VERSION = "1";

export type ModerationError = "petition-not-found" | "moderation-stale" | "moderation-not-allowed" | "request-invalid";

async function record(
  context: CoreContext,
  transaction: StorageOperations,
  petition: PetitionRow,
  next: ModerationState,
  request: Omit<ModerationRequest, "expectedRevision" | "claim" | "credentialId"> &
    Pick<ModerationActionRow, "actor" | "credentialId">,
  day: Day,
): Promise<void> {
  await transaction.updateModeration(petition.id, next);
  const actionId = context.random.uuid();
  await transaction.insertModerationAction({
    id: actionId,
    petitionId: petition.id,
    action: request.action,
    category: request.category,
    policyVersion: request.policyVersion,
    note: request.note,
    actor: request.actor,
    credentialId: request.credentialId,
    evidence: request.evidence,
    revision: next.revision,
    day,
    nonceHash: request.nonceHash ?? null,
    requestHash: request.requestHash ?? null,
  });
  await transaction.linkReportsToAction(petition.id, actionId);
  const content = moderationContent(request);
  await transaction.insertPetitionChange({
    petitionId: petition.id,
    day,
    kind: "moderation",
    content: canonicalize(content),
    evidence: MODERATION_EVIDENCE,
  });
  // The public entry names no one: "the site did X for reason Y on day Z".
  await queueTransparencyEntry(context, transaction, "moderation", petition.id, content);
}

export async function moderatePetition(
  context: CoreContext,
  request: ModerationRequest,
): Promise<Result<ModerationState, ModerationError | "challenge-invalid">> {
  const wantsCategory = CATEGORY_ACTIONS.includes(request.action);
  if (
    !MODERATION_ACTIONS.includes(request.action) ||
    (wantsCategory ? !MODERATION_CATEGORIES.includes(request.category!) : request.category !== null) ||
    request.note.length > 2_000
  )
    return err("request-invalid");
  const day = today(context);
  return context.storage.transaction(async (transaction) => {
    // The intake lock before the claim's account lock, in the order every other signed action takes them.
    await transaction.lockAnonymousIntake();
    if (!(await request.claim(transaction))) return err("challenge-invalid" as const);
    const petition = await transaction.lockPetition(request.petitionId, "update");
    if (!petition || petition.state === "draft") return err("petition-not-found" as const);
    if (petition.moderation.revision !== request.expectedRevision) return err("moderation-stale" as const);
    const next = nextModeration(petition.moderation, request.action, day);
    if (!next) return err("moderation-not-allowed" as const);
    await record(context, transaction, petition, next, { ...request, actor: "person" }, day);
    if (request.action === "remove") {
      const removalId = context.random.uuid();
      await transaction.insertRemoval(petition.id, removalId, day);
      await transaction.erasePetition(petition.id, removalId);
    }
    return ok(next);
  });
}

/**
 * An automated check hides a public petition for review: reversible, for a clear suspected category, and
 * logged as automated and "under review" (the suspicion is never published). It never blocks or removes. A person's decision on the petition is final: once a person has
 * acted, checks no longer act on it. A site-wide daily cap bounds what a faulty check can do.
 */
export async function automatedUnpublish(
  context: CoreContext,
  request: { petitionId: string; category: AutomatedCategory; expectedRevision: number; checkId: string },
): Promise<Result<ModerationState, ModerationError | "automated-not-allowed" | "automated-limit">> {
  if (!AUTOMATED_CATEGORIES.includes(request.category) || !/^[\w-]{1,80}$/.test(request.checkId))
    return err("request-invalid");
  const day = today(context);
  return context.storage.transaction(async (transaction) => {
    await transaction.lockAnonymousIntake();
    const petition = await transaction.lockPetition(request.petitionId, "update");
    if (!petition || petition.state === "draft") return err("petition-not-found" as const);
    if (petition.moderation.revision !== request.expectedRevision) return err("moderation-stale" as const);
    const history = await transaction.listModerationActions(petition.id);
    if (history.some((row) => row.actor !== "automated")) return err("automated-not-allowed" as const);
    const next = nextModeration(petition.moderation, "unpublish", day);
    if (!next) return err("moderation-not-allowed" as const);
    // Hides on different petitions hold different row locks: the shared count and the record that follows
    // are serialized by one quota lock (taken after the petition's, always in that order), or two could
    // both see room under the cap.
    await transaction.lockModerationQuota("automated", day);
    if ((await transaction.countModerationActions("automated", day)) >= context.config.moderation.automatedHidesPerDay)
      return err("automated-limit" as const);
    await record(
      context,
      transaction,
      petition,
      next,
      {
        petitionId: petition.id,
        action: "unpublish",
        // A check's suspicion is not a finding: publicly, and to the author, it is only "under review" until
        // a person upholds it with a reason. The suspected category stays in the evidence, for the administrator.
        category: "under-review",
        policyVersion: MODERATION_POLICY_VERSION,
        note: "",
        actor: "automated",
        credentialId: null,
        evidence: canonicalize({ checkId: request.checkId, suspected: request.category }),
      },
      day,
    );
    return ok(next);
  });
}
