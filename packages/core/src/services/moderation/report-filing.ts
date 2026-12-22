// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Public reports. A report costs what a signature costs: an account and an anonymous membership proof made on the
 * reporter's device. The proof's scope is one of the account's report slots for the day (`reportsPerAccountPerDay`),
 * so each account files a few a day at most while the report names no account. Only the tag's hash is kept, with the
 * day; the message binds the petition, reason, text and a single-use challenge, so a proof is good for this report
 * only.
 */
import { reportMessage, reportScope, sha256 } from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import { today, type CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import { written } from "../../schemas.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { MEMBERS_GROUP } from "../../constants.ts";
import { isSlot, statedTagHash, verifyScopedProof, type ScopedProofError } from "../membership/scoped-proof.ts";

export const REPORT_REASONS = ["illegal", "hate", "spam", "privacy", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export async function requestReportChallenge(context: CoreContext): Promise<{ challenge: Uint8Array; day: string }> {
  return { challenge: await issueChallenge(context, challengePurpose.report), day: today(context) };
}

export interface ReportRequest {
  petitionId: string;
  reason: ReportReason;
  details: string;
  /** The day the challenge was issued, which the proof's scope names. */
  day: string;
  slot: number;
  challenge: Uint8Array;
  proof: SemaphoreProof;
}

export type ReportError =
  | "report-invalid"
  | "petition-not-found"
  | "report-day-changed"
  | "challenge-invalid"
  | "report-slot-used"
  | ScopedProofError;

export async function fileReport(
  context: CoreContext,
  request: ReportRequest,
): Promise<Result<{ reportId: string; queueWasEmpty: boolean }, ReportError>> {
  if (
    !REPORT_REASONS.includes(request.reason) ||
    !written.report.details.safeParse(request.details).success ||
    !isSlot(request.slot, context.config.rateLimits.reportsPerAccountPerDay)
  )
    return err("report-invalid");
  const day = today(context);
  if (request.day !== day) return err("report-day-changed");
  const petition = await context.storage.getPetition(request.petitionId);
  if (!petition || petition.moderation.removedOn) return err("petition-not-found");
  const slotTag = await statedTagHash(request.proof);
  if (!slotTag) return err("proof-invalid");
  // Said before the proof is checked and the challenge spent: the device tries its next slot with the same challenge.
  if (await context.storage.budgetSpent("report-slot", slotTag, day)) return err("report-slot-used");
  // A challenge the site does not hold buys no proof check; it is spent below, with the slot.
  const challengeHash = await sha256(request.challenge);
  if (!(await context.storage.challengeLive(challengeHash, challengePurpose.report, context.clock.now())))
    return err("challenge-invalid");
  const proved = await verifyScopedProof(context, MEMBERS_GROUP, request.proof, {
    scope: await reportScope(day, request.slot),
    message: await reportMessage(petition.slug, request.reason, request.details, request.challenge),
  });
  if (!proved.ok) return proved;
  // A refusal rolls the transaction back (Storage.transaction): a slot lost to a concurrent report leaves
  // the challenge unspent for the next slot.
  return context.storage.transaction(async (transaction) => {
    if (!(await transaction.consumeChallenge(challengeHash, challengePurpose.report, context.clock.now())))
      return err("challenge-invalid" as const);
    if (!(await transaction.spendBudget("report-slot", slotTag, day, 1))) return err("report-slot-used" as const);
    const queueWasEmpty = (await transaction.summarizeOpenReports()).count === 0;
    const reportId = context.random.uuid();
    await transaction.insertReport({
      id: reportId,
      petitionId: petition.id,
      reason: request.reason,
      details: request.details,
      fromAuthor: false,
      day,
    });
    return ok({ reportId, queueWasEmpty });
  });
}
