// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Submissions, spent tickets, withdrawal notices, the submissions log and
 * retrievals. Uniqueness exists only on ticket_hash.
 */
import type {
  RetrievalKind,
  RetrievalStore,
  SubmissionRow,
  SubmissionStore,
  WithdrawalNoticeRow,
} from "@petitions/core";
import { ADMISSION_ID_PREFIX, epochMinutes, EXPORT_PAGE_ROWS } from "@petitions/core";
import { bytes, chunks, purgeSome, type SqlQueries } from "./connection.ts";
import { batchDigest } from "./scratch/layout.ts";
import { lock, lockShared } from "./locks.ts";

/*
 * Rows as these queries read them (see connection.ts): camelCase columns, bytea as bytes, dates as "YYYY-MM-DD".
 * The declared shapes let the compiler check each mapper; SQL still has to return them.
 */
interface SubmissionsTableRow {
  id: string;
  petitionId: string;
  versionHash: Uint8Array;
  ciphertext: Uint8Array;
  sealedStatement: Uint8Array;
  submissionHash: Uint8Array;
  exportNo: number | null;
  receivedDay: string;
  /** The log entry an export page joins to it. */
  logSeq: number;
}

interface WithdrawalNoticesTableRow {
  id: string;
  petitionId: string;
  sealedStatement: Uint8Array;
  exportNo: number | null;
  receivedDay: string;
  slotNo: number;
  slotMinutes: number;
}

interface LogQueueTableRow {
  petitionId: string;
  ciphertextHash: Uint8Array;
  slotNo: number;
  slotMinutes: number;
  day: string;
}

interface LogTableRow {
  petitionId: string;
  seq: number;
  ciphertextHash: Uint8Array;
  entryHash: Uint8Array;
  day: string;
}

interface RetrievalsTableRow {
  petitionId: string;
  exportNo: number;
  kind: RetrievalKind;
  submissionCount: number;
  noticeCount: number;
  comparisonCount: number;
  authorAssertion: string;
  resumeTokenHash: Uint8Array;
  resumeExpires: Date;
  day: string;
}

function decodeSubmissionRow(row: SubmissionsTableRow): SubmissionRow {
  return {
    id: row.id,
    petitionId: row.petitionId,
    versionHash: bytes(row.versionHash),
    ciphertext: bytes(row.ciphertext),
    sealedStatement: bytes(row.sealedStatement),
    submissionHash: bytes(row.submissionHash),
    exportNo: row.exportNo,
    receivedDay: row.receivedDay,
  };
}

function toNotice(row: WithdrawalNoticesTableRow): WithdrawalNoticeRow {
  return {
    id: row.id,
    petitionId: row.petitionId,
    sealedStatement: bytes(row.sealedStatement),
    exportNo: row.exportNo,
    receivedDay: row.receivedDay,
    slotNo: row.slotNo,
    slotMinutes: row.slotMinutes,
  };
}

/** The slots whose end the clock has passed at `closedBy`: a queue row or notice of one may be published. */
export const slotsClosedBy = (sql: SqlQueries, closedBy: Date) =>
  sql`(slot_no + 1) * slot_minutes <= ${epochMinutes(closedBy)}`;

export function submissionQueries(sql: SqlQueries): SubmissionStore {
  const insertSubmissions: SubmissionStore["insertSubmissions"] = async (rows) => {
    for (const chunk of chunks(rows, 1000)) {
      const values = chunk.map((row) => ({
        id: row.id,
        petition_id: row.petitionId,
        version_hash: row.versionHash,
        ciphertext: row.ciphertext,
        sealed_statement: row.sealedStatement,
        submission_hash: row.submissionHash,
        export_no: row.exportNo,
        received_day: row.receivedDay,
      }));
      await sql`insert into submissions ${sql(
        values,
        "id",
        "petition_id",
        "version_hash",
        "ciphertext",
        "sealed_statement",
        "submission_hash",
        "export_no",
        "received_day",
      )}`;
    }
  };
  const queueSubmissionsLogs: SubmissionStore["queueSubmissionsLogs"] = async (rows) => {
    for (const chunk of chunks(rows, 5000)) {
      const values = chunk.map((row) => ({
        submission_id: row.submissionId ?? null,
        petition_id: row.petitionId,
        ciphertext_hash: row.ciphertextHash,
        slot_no: row.slotNo,
        slot_minutes: row.slotMinutes,
        day: row.day,
      }));
      await sql`insert into submissions_log_queue ${sql(
        values,
        "submission_id",
        "petition_id",
        "ciphertext_hash",
        "slot_no",
        "slot_minutes",
        "day",
      )}`;
    }
  };
  return {
    async publicationCutoff() {
      const [state] = await sql<{ cutoff: Date }[]>`select cutoff from publication_state where singleton`;
      return state!.cutoff;
    },
    async intakeOperationExists(id) {
      return (await sql`select 1 from intake_operations where id = ${id}`).length > 0;
    },
    async recordIntakeReceipt(operation, day, outcome) {
      // The digest publication would record for the operation, so a receipt reads the same either way.
      await sql`insert into intake_operations (id, digest, outcome, day)
        values (${operation.id}, ${batchDigest([operation])}, ${outcome}, ${day})`;
    },
    async purgeIntakeReceipts(beforeDay) {
      await purgeSome(
        sql,
        "intake_operations",
        sql`day < ${beforeDay} and not (outcome = 'suppressed' and id like ${`${ADMISSION_ID_PREFIX}%`})`,
      );
    },
    async lockAnonymousIntake() {
      await lock(sql, "anonymous-intake");
    },
    async lockAnonymousIntakeShared() {
      await lockShared(sql, "anonymous-intake");
    },
    async lockMembershipIntake(family) {
      await lock(sql, "membership-intake", family);
    },
    async isTicketSpent(hash) {
      return (await sql`select 1 from spent_tickets where ticket_hash = ${hash}`).length > 0;
    },
    async insertSpentTickets(rows) {
      let inserted = 0;
      for (const chunk of chunks(rows, 5000)) {
        const values = chunk.map((row) => ({ ticket_hash: row.ticketHash, epoch_id: row.epochId }));
        inserted += (
          await sql`insert into spent_tickets ${sql(values, "ticket_hash", "epoch_id")}
            on conflict (ticket_hash) do nothing returning 1`
        ).length;
      }
      return inserted;
    },
    async submissionHashExists(petitionId, submissionHash) {
      const [row] =
        await sql`select 1 from submissions where petition_id = ${petitionId} and submission_hash = ${submissionHash}`;
      return row !== undefined;
    },
    async submissionAccepted(operationId, petitionId, submissionHash) {
      const [row] = await sql<{ accepted: boolean }[]>`
        select exists (select 1 from intake_operations where id = ${operationId})
          or exists (select 1 from submissions
            where petition_id = ${petitionId} and submission_hash = ${submissionHash}) as accepted`;
      return row!.accepted;
    },
    insertSubmission: (row) => insertSubmissions([row]),
    insertSubmissions,
    async submissionActivity(petitionId, fromDay, throughDay) {
      return sql<{ day: string; count: number }[]>`
        select day, count from submissions_log_days
        where petition_id = ${petitionId} and day >= ${fromDay} and day <= ${throughDay}
        order by day desc`;
    },
    queueSubmissionsLog: (row) => queueSubmissionsLogs([row]),
    queueSubmissionsLogs,
    async takeQueuedSubmissionsLog(closedBy) {
      const rows = await sql<LogQueueTableRow[]>`delete from submissions_log_queue where ${slotsClosedBy(sql, closedBy)}
        returning petition_id, ciphertext_hash, slot_no, slot_minutes, day`;
      return rows.map((row) => ({
        petitionId: row.petitionId,
        ciphertextHash: bytes(row.ciphertextHash),
        slotNo: row.slotNo,
        slotMinutes: row.slotMinutes,
        day: row.day,
      }));
    },
    async lockSubmissionsLog(petitionId) {
      await lock(sql, "submissions-log", petitionId);
      const [row] = await sql<Pick<LogTableRow, "seq" | "entryHash">[]>`select seq, entry_hash from submissions_log
        where petition_id = ${petitionId} order by seq desc limit 1`;
      return row ? { seq: row.seq, entryHash: bytes(row.entryHash) } : undefined;
    },
    async insertSubmissionsLogEntries(rows) {
      for (const chunk of chunks(rows, 5000)) {
        const values = chunk.map((row) => ({
          petition_id: row.petitionId,
          seq: row.seq,
          ciphertext_hash: row.ciphertextHash,
          entry_hash: row.entryHash,
          day: row.day,
        }));
        await sql`insert into submissions_log ${sql(values, "petition_id", "seq", "ciphertext_hash", "entry_hash", "day")}`;
      }
    },
    async listSubmissionsLog(petitionId, afterSeq, limit) {
      const rows = await sql<
        LogTableRow[]
      >`select * from submissions_log where petition_id = ${petitionId} and seq > ${afterSeq}::bigint
        order by seq limit ${limit}`;
      return rows.map((row) => ({
        petitionId: row.petitionId,
        seq: row.seq,
        ciphertextHash: bytes(row.ciphertextHash),
        entryHash: bytes(row.entryHash),
        day: row.day,
      }));
    },
    async insertWithdrawalNotice(row) {
      await sql`insert into withdrawal_notices (id, petition_id, sealed_statement, export_no, received_day, slot_no, slot_minutes)
        values (${row.id}, ${row.petitionId}, ${row.sealedStatement}, ${row.exportNo}, ${row.receivedDay},
          ${row.slotNo}, ${row.slotMinutes})`;
    },
    async countWithdrawalNotices(petitionId, closedBy) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from withdrawal_notices
        where petition_id = ${petitionId} and ${slotsClosedBy(sql, closedBy)}`;
      return row!.count;
    },
    async countLoggedSubmissions(petitionId) {
      const [row] = await sql<{ count: number }[]>`select coalesce(max(seq), 0)::int as count from submissions_log
        where petition_id = ${petitionId}`;
      return row!.count;
    },
  };
}

export function retrievalQueries(sql: SqlQueries): RetrievalStore {
  return {
    async lastExportNo(petitionId) {
      const [row] = await sql<
        { last: number }[]
      >`select coalesce(max(export_no), 0)::int as last from retrievals where petition_id = ${petitionId}`;
      return row!.last;
    },
    async insertRetrieval(row) {
      await sql`insert into retrievals (petition_id, export_no, kind, submission_count, notice_count, comparison_count,
          author_assertion, resume_token_hash, resume_expires, day)
        values (${row.petitionId}, ${row.exportNo}, ${row.kind}, ${row.submissionCount}, ${row.noticeCount},
          ${row.comparisonCount}, ${row.authorAssertion}, ${row.resumeTokenHash}, ${row.resumeExpires}, ${row.day})`;
    },
    async stampExport(petitionId, exportNo, closedBy) {
      // Only what the public log already shows: a signature of a slot still open waits for the next, also
      // when the log shows another copy of its record.
      const submissions = await sql`update submissions s set export_no = ${exportNo}
        where s.petition_id = ${petitionId} and s.export_no is null
          and (s.ciphertext is null or exists (select 1 from submissions_log l
            where l.petition_id = s.petition_id and l.ciphertext_hash = s.ciphertext_hash))
          and not exists (select 1 from submissions_log_queue q where q.submission_id = s.id)
        returning 1`;
      const notices = await sql`update withdrawal_notices set export_no = ${exportNo}
        where petition_id = ${petitionId} and export_no is null
          and ${slotsClosedBy(sql, closedBy)} returning 1`;
      return { submissions: submissions.length, notices: notices.length };
    },
    async findRetrievalByResumeToken(tokenHash, now) {
      const [row] = await sql<
        RetrievalsTableRow[]
      >`select * from retrievals where resume_token_hash = ${tokenHash} and resume_expires > ${now}`;
      if (!row) return undefined;
      return { ...row, resumeTokenHash: bytes(row.resumeTokenHash) };
    },
    async exportSubmissionsPage(
      petitionId,
      exportNo,
      after = { seq: 0, id: "00000000-0000-0000-0000-000000000000" },
      limit = EXPORT_PAGE_ROWS,
    ) {
      const rows = await sql<SubmissionsTableRow[]>`select s.*, l.seq as log_seq from submissions_log l
        join submissions s on s.petition_id = l.petition_id and s.ciphertext_hash = l.ciphertext_hash
        where l.petition_id = ${petitionId} and l.seq >= ${after.seq} and (l.seq, s.id) > (${after.seq}, ${after.id}::uuid)
          and s.export_no <= ${exportNo} and not exists (select 1 from submissions_log first
            where first.petition_id = l.petition_id and first.ciphertext_hash = l.ciphertext_hash and first.seq < l.seq)
        order by l.seq, s.id limit ${limit}`;
      const last = rows.length === limit ? rows.at(-1) : undefined;
      return {
        rows: rows.map(decodeSubmissionRow),
        ...(last && { next: { seq: last.logSeq, id: last.id } }),
      };
    },
    async exportNoticesPage(petitionId, fromExportNo, throughExportNo, after) {
      const start = after ? sql`and (received_day, id) > (${after.day}::date, ${after.id}::uuid)` : sql``;
      const rows = await sql<
        WithdrawalNoticesTableRow[]
      >`select * from withdrawal_notices where petition_id = ${petitionId}
        and export_no between ${fromExportNo} and ${throughExportNo}
        and sealed_statement is not null ${start}
        order by received_day, id limit ${EXPORT_PAGE_ROWS}`;
      const last = rows.length === EXPORT_PAGE_ROWS ? rows.at(-1) : undefined;
      return {
        rows: rows.map(toNotice),
        ...(last && { next: { day: last.receivedDay, id: last.id } }),
      };
    },
    async countRetrievals(petitionIds) {
      const [row] = await sql<
        { count: number }[]
      >`select count(*)::int as count from retrievals where petition_id = any(${[...petitionIds]}::uuid[])`;
      return row!.count;
    },
    async listRetrievals(petitionId) {
      const rows = await sql<
        Omit<RetrievalsTableRow, "resumeTokenHash" | "resumeExpires">[]
      >`select petition_id, export_no, kind, submission_count, notice_count, comparison_count, author_assertion, day
        from retrievals where petition_id = ${petitionId} order by export_no`;
      return [...rows];
    },
  };
}
