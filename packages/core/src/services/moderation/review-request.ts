// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { today, type CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";

/** "Request review": an entry in the reports' queue, marked as from the author. One open request at a time. */
export async function requestReview(
  context: CoreContext,
  petitionId: string,
  message: string,
): Promise<Result<{ reportId: string; queueWasEmpty: boolean }, "petition-not-found" | "review-open">> {
  return context.storage.transaction(async (transaction) => {
    if (!(await transaction.lockPetition(petitionId, "update"))) return err("petition-not-found" as const);
    const open = (await transaction.listReports({ petitionId })).some(
      (row) => row.fromAuthor && row.status !== "closed",
    );
    if (open) return err("review-open" as const);
    const queueWasEmpty = (await transaction.summarizeOpenReports()).count === 0;
    const reportId = context.random.uuid();
    await transaction.insertReport({
      id: reportId,
      petitionId,
      reason: "review",
      details: message,
      day: today(context),
      fromAuthor: true,
    });
    return ok({ reportId, queueWasEmpty });
  });
}
