// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Author-signed lifecycle transitions (extend, close, record delivery, archive), the optional published delivery count,
 * and the scheduler's automatic ones (close on `closesOn`, archive after 90 days, purge). Every change is recorded in
 * the public change log and the transparency log.
 */
import { canonicalize, lifecycleChallenge, reviewedCountChallenge } from "@petitions/crypto";
import {
  applyTransition,
  dueTransition,
  type AuthorTransition,
  type PetitionState,
  type TransitionError,
  type TransitionRequest,
} from "../../lifecycle.ts";
import type { ChangePayload } from "../../transparency.ts";
import { lifecyclePolicy, today, type CoreContext } from "../../context.ts";
import { addDays } from "../../dates.ts";
import { err, ok, type Result } from "../../result.ts";
import { SCHEDULE_EVIDENCE } from "../../change-content.ts";
import { isErased } from "../../visibility.ts";
import type { PetitionRow } from "../../rows.ts";
import type { StorageOperations } from "../../ports.ts";
import { queueTransparencyEntry } from "../site/logs.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { changesFull, signedAuthorAction, type AuthorActionRefusal } from "./author-action.ts";

export type AuthorTransitionError = TransitionError | AuthorActionRefusal;

/** Who asked for a transition, as its change records it. */
type TransitionContent = Extract<ChangePayload, { form: "transition" }>["content"];

const purpose = challengePurpose.lifecycle;

export function requestLifecycleNonce(context: CoreContext, petitionId: string): Promise<Uint8Array> {
  return issueChallenge(context, purpose(petitionId));
}

function toRequest(transition: AuthorTransition): TransitionRequest {
  if (transition.kind === "close") return { kind: "close", by: "author" };
  return transition;
}

/** What a transition records: its change in the petition's history, and the `change` entry announcing it. */
export function transitionRecord(
  change: TransitionRequest["kind"],
  content: TransitionContent,
  state: PetitionState,
  evidence: string,
) {
  return {
    change: { kind: change, content: canonicalize(content), evidence },
    entry: { form: "transition", change, content, state } satisfies ChangePayload,
  };
}

async function applyAndRecord(
  context: CoreContext,
  transaction: StorageOperations,
  petition: PetitionRow,
  request: TransitionRequest,
  content: TransitionContent,
  evidence: string,
): Promise<Result<PetitionRow, TransitionError>> {
  const day = today(context);
  const outcome = applyTransition(petition, request, day, lifecyclePolicy(context.config));
  if (!outcome.ok) return outcome;
  if (!outcome.value.changed) return ok(petition);
  if (outcome.value.facts.state === "purged") await transaction.purgePetitionData(petition.id);
  await transaction.updateLifecycle(petition.id, outcome.value.facts);
  const record = transitionRecord(request.kind, content, outcome.value.facts.state, evidence);
  await transaction.insertPetitionChange({ petitionId: petition.id, day, ...record.change });
  await queueTransparencyEntry(context, transaction, "change", petition.id, record.entry);
  return ok({ ...petition, ...outcome.value.facts });
}

export async function authorTransition(
  context: CoreContext,
  petitionId: string,
  transition: AuthorTransition,
  nonce: Uint8Array,
  assertion: unknown,
): Promise<Result<PetitionRow, AuthorTransitionError>> {
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found");
  const challenge = await lifecycleChallenge(petitionId, transition.kind, transition, nonce);
  return signedAuthorAction(
    context,
    petition,
    { purpose: purpose(petitionId), nonce, assertion, challenge },
    (transaction, locked, { evidence }) =>
      // A petition the site removed is over: the author can no longer reopen, extend or deliver it.
      locked.moderation.removedOn
        ? Promise.resolve(err("transition-not-allowed" as const))
        : applyAndRecord(context, transaction, locked, toRequest(transition), transition, evidence),
  );
}

export interface ReviewedCountInput {
  count: number;
}

export async function publishReviewedCount(
  context: CoreContext,
  petitionId: string,
  input: ReviewedCountInput,
  nonce: Uint8Array,
  assertion: unknown,
): Promise<Result<void, AuthorTransitionError | "invalid-count" | "changes-full">> {
  if (!Number.isSafeInteger(input.count) || input.count < 0 || Object.keys(input).length !== 1)
    return err("invalid-count");
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found");
  const challenge = await reviewedCountChallenge(petitionId, petition.currentVersionHash, input, nonce);
  const day = today(context);
  return signedAuthorAction(
    context,
    petition,
    { purpose: purpose(petitionId), nonce, assertion, challenge },
    async (transaction, locked, { evidence }) => {
      if (isErased(locked)) return err("transition-not-allowed" as const);
      if (await changesFull(transaction, petitionId, "reviewed-count", day)) return err("changes-full" as const);
      await transaction.updateReviewedCount(petitionId, { count: input.count, day });
      await transaction.insertPetitionChange({
        petitionId,
        day,
        kind: "reviewed-count",
        content: canonicalize(input),
        evidence,
      });
      await queueTransparencyEntry(context, transaction, "reviewed-count", petitionId, { count: input.count });
      return ok(undefined);
    },
  );
}

/** The petitions one scheduler tick moves on: each takes the exclusive intake lock, so a backlog drains over ticks. */
const DUE_PER_TICK = 200;

/** Scheduler job: applies the automatic transitions that are due, to the petitions they are due on. */
export async function runLifecycleSchedule(context: CoreContext): Promise<number> {
  let applied = 0;
  const policy = lifecyclePolicy(context.config);
  const day = today(context);
  const due = await context.storage.listDuePetitionIds(
    {
      today: day,
      closedThrough: addDays(day, -policy.autoArchiveAfterCloseDays),
      archivedThrough: addDays(day, -policy.purgeAfterArchiveDays),
    },
    DUE_PER_TICK,
  );
  for (const petitionId of due) {
    await context.storage.transaction(async (transaction) => {
      await transaction.lockAnonymousIntake();
      let petition = await transaction.lockPetition(petitionId, "update");
      // A petition may need several steps on the same run (for example close, then archive later days).
      for (let step = 0; petition && step < 3; step++) {
        const due = dueTransition(petition, today(context), policy);
        if (!due) break;
        const outcome = await applyAndRecord(
          context,
          transaction,
          petition,
          due,
          { by: "schedule" },
          SCHEDULE_EVIDENCE,
        );
        if (!outcome.ok) break;
        petition = outcome.value;
        applied++;
      }
    });
  }
  return applied;
}
