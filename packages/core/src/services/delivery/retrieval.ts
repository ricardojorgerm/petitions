// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Retrieval: logged before served. The author asserts over `H(L(export) ‖ petitionId ‖ versionHash ‖ exportNo ‖ kind ‖
 * nonce)`; in one transaction the server appends to the retrieval and transparency logs, stamps the included rows with
 * `exportNo` and issues a 10-minute resume token, and fetches with the token add no entries. The log proves how often
 * the author downloaded from the site, not that kept copies were re-opened offline.
 */
import { exportChallenge, sha256, toBase64Url, utf8 } from "@petitions/crypto";
import { isAllowed } from "../../lifecycle.ts";
import { expiryAfter, today, type CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import type { ExportCursor, RetrievalKind, SubmissionRow, WithdrawalNoticeRow } from "../../rows.ts";
import { queueTransparencyEntry } from "../site/logs.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { signedAuthorAction, type AuthorActionRefusal } from "../petitions/author-action.ts";

/**
 * What each kind of list holds. A cumulative list holds every logged signature and notice so far. A
 * supplementary one holds only what its own export stamped, and serves the earlier signatures too.
 */
const RETRIEVAL_KINDS = {
  full: { cumulative: true },
  supplementary: { cumulative: false },
} as const satisfies Record<RetrievalKind, { cumulative: boolean }>;

/** Export numbers count from 1: an author's first list. */
const FIRST_EXPORT_NO = 1;
export const EXPORT_PAGE_ROWS = 500;

export type RetrievalError =
  AuthorActionRefusal | "retrieve-not-allowed" | "export-number-stale" | "resume-token-invalid";

export async function prepareExport(
  context: CoreContext,
  accountId: string,
  petitionId: string,
): Promise<Result<{ exportNo: number; nonce: Uint8Array; versionHash: Uint8Array }, RetrievalError>> {
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found");
  if (petition.authorAccountId !== accountId) return err("not-author");
  // After removal the site holds no signatures: there is no list to retrieve.
  if (!isAllowed("retrieve", petition.state) || petition.moderation.removedOn) return err("retrieve-not-allowed");
  const exportNo = (await context.storage.lastExportNo(petitionId)) + 1;
  return ok({
    exportNo,
    nonce: await issueChallenge(context, challengePurpose.export(petitionId)),
    versionHash: petition.currentVersionHash,
  });
}

export interface ConfirmExportRequest {
  petitionId: string;
  kind: RetrievalKind;
  exportNo: number;
  nonce: Uint8Array;
  assertion: unknown;
}

export async function confirmExport(
  context: CoreContext,
  request: ConfirmExportRequest,
): Promise<Result<{ resumeToken: string; exportNo: number }, RetrievalError>> {
  const petition = await context.storage.getPetition(request.petitionId);
  if (!petition) return err("petition-not-found");
  const { cumulative } = RETRIEVAL_KINDS[request.kind];
  const challenge = await exportChallenge(
    petition.id,
    petition.currentVersionHash,
    request.exportNo,
    request.kind,
    request.nonce,
  );
  const resumeToken = toBase64Url(context.random.bytes(32));
  const day = today(context);
  return signedAuthorAction(
    context,
    petition,
    { purpose: challengePurpose.export(petition.id), nonce: request.nonce, assertion: request.assertion, challenge },
    async (transaction, locked, { evidence }) => {
      if (!isAllowed("retrieve", locked.state) || locked.moderation.removedOn)
        return err("retrieve-not-allowed" as const);
      if ((await transaction.lastExportNo(petition.id)) + 1 !== request.exportNo)
        return err("export-number-stale" as const);
      // Only what the closed slots show: later signatures and notices go in the next list.
      const now = context.clock.now();
      const stamped = await transaction.stampExport(petition.id, request.exportNo, now);
      const logged = await transaction.countLoggedSubmissions(petition.id);
      const counts = cumulative
        ? { submissions: logged, notices: await transaction.countWithdrawalNotices(petition.id, now) }
        : stamped;
      const comparisonCount = cumulative ? 0 : logged - stamped.submissions;
      await transaction.insertRetrieval({
        petitionId: petition.id,
        exportNo: request.exportNo,
        kind: request.kind,
        submissionCount: counts.submissions,
        noticeCount: counts.notices,
        comparisonCount,
        authorAssertion: evidence,
        resumeTokenHash: await sha256(utf8(resumeToken)),
        resumeExpires: expiryAfter(context, context.config.windows.resumeTokenMinutes),
        day,
      });
      const entry = { exportNo: request.exportNo, submissionCount: counts.submissions };
      await queueTransparencyEntry(
        context,
        transaction,
        "retrieval",
        petition.id,
        request.kind === "supplementary"
          ? { ...entry, kind: request.kind, comparisonCount }
          : { ...entry, kind: request.kind },
      );
      return ok({ resumeToken, exportNo: request.exportNo });
    },
  );
}

/** One page of a logged export. Submissions and notices share the row limit. */
export interface ExportContents {
  petitionId: string;
  exportNo: number;
  kind: RetrievalKind;
  submissions: SubmissionRow[];
  /** Where the next page starts, when there may be one. */
  next?: ExportCursor;
  notices: WithdrawalNoticeRow[];
}

/**
 * Serves a page of sealed rows for a logged retrieval to its petition's author; repeat fetches within the token's
 * life add no log entries.
 */
export async function fetchExport(
  context: CoreContext,
  resumeToken: string,
  accountId: string,
  after?: ExportCursor,
): Promise<Result<ExportContents, RetrievalError>> {
  const row = await context.storage.findRetrievalByResumeToken(await sha256(utf8(resumeToken)), context.clock.now());
  // Someone else's token is answered as a wrong one, before any sealed row is read.
  if (!row || (await context.storage.getPetition(row.petitionId))?.authorAccountId !== accountId)
    return err("resume-token-invalid");
  const submissionsAfter = after && "submissions" in after ? after.submissions : undefined;
  const noticesAfter = after && "notices" in after ? after.notices : undefined;
  const firstNoticeExport = RETRIEVAL_KINDS[row.kind].cumulative ? FIRST_EXPORT_NO : row.exportNo;
  // Serve notices first, sharing their last page with submissions if there is room. Once submissions start,
  // their cursor resumes submissions alone, including links issued when all notices were on the first page.
  const notices = submissionsAfter
    ? { rows: [] }
    : await context.storage.exportNoticesPage(row.petitionId, firstNoticeExport, row.exportNo, noticesAfter);
  const submissions = notices.next
    ? { rows: [] }
    : await context.storage.exportSubmissionsPage(
        row.petitionId,
        row.exportNo,
        submissionsAfter,
        EXPORT_PAGE_ROWS - notices.rows.length,
      );
  const next = notices.next ? { notices: notices.next } : submissions.next && { submissions: submissions.next };
  return ok({
    petitionId: row.petitionId,
    exportNo: row.exportNo,
    kind: row.kind,
    submissions: submissions.rows,
    notices: notices.rows,
    ...(next && { next }),
  });
}
