// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Challenges, the mail queue, reports and the site's limits. */
import type { LimitChangeRow, ReportStatus, SiteLimits, SupportStore } from "@petitions/core";
import { bytes, optionalBytes, purgeSome, type SqlQueries, type Row } from "./connection.ts";
import { lock } from "./locks.ts";
import { endSharedLists } from "./shared-lists.ts";

export function toLimitChange(row: Row): LimitChangeRow {
  return {
    id: row["id"] as string,
    values: (row["limitValues"] ?? {}) as LimitChangeRow["values"],
    revision: row["revision"] as number,
    credentialId: row["credentialId"] as string,
    evidence: row["evidence"] as string,
    day: row["day"] as LimitChangeRow["day"],
    nonceHash: optionalBytes(row["nonceHash"]),
    requestHash: optionalBytes(row["requestHash"]),
  };
}

function toSiteLimits([row]: Row[]): SiteLimits {
  return { values: (row?.["limitValues"] ?? {}) as SiteLimits["values"], revision: (row?.["revision"] as number) ?? 0 };
}

export function supportQueries(sql: SqlQueries): SupportStore {
  return {
    getSiteLimits: async () => toSiteLimits(await sql<Row[]>`select * from site_limits where id = 1`),
    lockSiteLimits: async () => toSiteLimits(await sql<Row[]>`select * from site_limits where id = 1 for update`),
    async setSiteLimits(limits) {
      await sql`update site_limits set limit_values = ${JSON.stringify(limits.values)}::text::jsonb,
        revision = ${limits.revision} where id = 1`;
    },
    async insertLimitChange(row) {
      await sql`insert into limit_changes (id, limit_values, revision, credential_id, evidence, day, nonce_hash,
          request_hash)
        values (${row.id}, ${JSON.stringify(row.values)}::text::jsonb, ${row.revision}, ${row.credentialId},
          ${row.evidence}, ${row.day}, ${row.nonceHash}, ${row.requestHash})`;
    },
    async findLimitChangeByNonce(nonceHash) {
      const [row] = await sql<Row[]>`select * from limit_changes where nonce_hash = ${nonceHash}`;
      return row ? toLimitChange(row) : undefined;
    },
    async listLimitChanges(limit) {
      return (await sql<Row[]>`select * from limit_changes order by revision desc limit ${limit}`).map(toLimitChange);
    },
    async databaseBytes() {
      const [row] = await sql<{ size: string }[]>`select pg_database_size(current_database())::text as size`;
      return Number(row!.size);
    },
    async countPublicationsOn(day) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from petitions
        where published_on = ${day}`;
      return row!.count;
    },
    async lockEmailIssuance(requestFingerprint, rateKey, domainRateKey) {
      const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
      await lock(sql, "email-issuance", hex(requestFingerprint));
      await lock(sql, "email-quota", hex(rateKey));
      if (domainRateKey) await lock(sql, "email-domain-quota", hex(domainRateKey));
    },
    async insertChallenge(row, now, maximum) {
      // The ceiling is per kind of purpose ("login", "withdraw", "export:…" → "export"), so a flood of one
      // anonymous kind cannot shut out the others.
      const kind = row.purpose.split(":")[0]!;
      const rows = await sql`insert into challenges (challenge_hash, purpose, expires_at)
        select ${row.challengeHash}, ${row.purpose}, ${row.expiresAt}
        where (select count(*) from challenges where (purpose = ${kind} or purpose like ${kind + ":%"})
          and expires_at > ${now}) < ${maximum}
        returning 1`;
      return rows.length === 1;
    },
    async consumeChallenge(challengeHash, purpose, now, reservationBinding) {
      const rows = await sql`delete from challenges where challenge_hash = ${challengeHash}
        and purpose = ${purpose} and expires_at > ${now}
        and reserved_for is not distinct from ${reservationBinding ?? null}::bytea returning 1`;
      return rows.length === 1;
    },
    async challengeLive(challengeHash, purpose, now) {
      const rows = await sql`select 1 from challenges where challenge_hash = ${challengeHash}
        and purpose = ${purpose} and expires_at > ${now} and reserved_for is null`;
      return rows.length === 1;
    },
    async reserveWithdrawalChallenge(hash, binding, now) {
      const rows = await sql`update challenges set reserved_for = ${binding}
        where challenge_hash = ${hash} and purpose = 'withdraw' and expires_at > ${now}
          and (reserved_for is null or reserved_for = ${binding}) returning 1`;
      return rows.length === 1;
    },
    async lockWithdrawalChallenge(hash, binding, now) {
      const rows = await sql`select 1 from challenges
        where challenge_hash = ${hash} and purpose = 'withdraw' and expires_at > ${now}
          and reserved_for = ${binding} for update`;
      return rows.length === 1;
    },
    async releaseWithdrawalChallenge(hash, binding) {
      await sql`update challenges set reserved_for = null
        where challenge_hash = ${hash} and purpose = 'withdraw' and reserved_for = ${binding}`;
    },
    async enqueueEmail(row) {
      await sql`insert into email_queue (id, send_after, expires_at, sealed_message)
        values (${row.id}, ${row.sendAfter}, ${row.expiresAt}, ${row.sealedMessage})`;
    },
    async claimDueEmails(now, limit, until) {
      // A claim moves the send slot: the row is due again, to anyone, once the claim ends.
      const rows = await sql<Row[]>`update email_queue set send_after = ${until} where id in (
          select id from email_queue where send_after <= ${now} and expires_at > ${now}
          order by id limit ${limit} for update skip locked)
        returning *`;
      return rows.map((row) => ({
        id: row["id"] as string,
        sendAfter: row["sendAfter"] as Date,
        expiresAt: row["expiresAt"] as Date,
        sealedMessage: bytes(row["sealedMessage"]),
      }));
    },
    async deleteEmail(id) {
      await sql`delete from email_queue where id = ${id}`;
    },
    async insertReport(row) {
      await sql`insert into reports (id, petition_id, reason, details, day, from_author)
        values (${row.id}, ${row.petitionId}, ${row.reason}, ${row.details}, ${row.day}, ${row.fromAuthor})`;
    },
    async listReports(filter) {
      const rows = await sql<Row[]>`select r.*, p.slug as petition_slug from reports r
        left join petitions p on p.id = r.petition_id
        where ${filter.status ? sql`r.status = ${filter.status}` : sql`true`}
          and ${filter.petitionId ? sql`r.petition_id = ${filter.petitionId}` : sql`true`}
        order by r.day, r.id limit 500`;
      return rows.map((row) => ({
        id: row["id"] as string,
        petitionId: (row["petitionId"] ?? null) as string | null,
        petitionSlug: (row["petitionSlug"] ?? null) as string | null,
        reason: row["reason"] as string,
        details: row["details"] as string,
        day: row["day"] as string,
        fromAuthor: row["fromAuthor"] === true,
        status: row["status"] as ReportStatus,
        closedOn: (row["closedOn"] ?? null) as string | null,
        actionId: (row["actionId"] ?? null) as string | null,
      }));
    },
    async setReportStatus(id, status, day) {
      const rows = await sql`update reports set status = ${status},
          closed_on = ${status === "closed" ? day : null}
        where id = ${id} returning id`;
      return rows.length === 1;
    },
    async linkReportsToAction(petitionId, actionId) {
      await sql`update reports set action_id = ${actionId}
        where petition_id = ${petitionId} and status <> 'closed'`;
    },
    async summarizeOpenReports() {
      const [row] = await sql<{ count: number; oldestDay: string | null }[]>`
        select count(*)::int as count, min(day) as oldest_day from reports where status <> 'closed'`;
      return { count: row?.count ?? 0, oldestDay: row?.oldestDay ?? null };
    },
    async purgeClosedReports(closedBefore) {
      await purgeSome(sql, "reports", sql`status = 'closed' and closed_on < ${closedBefore}`);
    },
    async purgeExpired(now, today) {
      for (const table of ["challenges", "ticket_issuance_cache", "admission_upgrades"])
        await purgeSome(sql, table, sql`expires_at <= ${now}`);
      // Unsent emails past their usefulness are dropped, even if sending kept failing.
      await purgeSome(sql, "email_queue", sql`expires_at <= ${now}`);
      await purgeSome(sql, "budgets", sql`budget = 'withdrawal-place' and day < ${today}`);
      await sql`update retrievals set resume_token_hash = null, resume_expires = null where resume_expires <= ${now}`;
      await endSharedLists(sql, sql`expires_on < ${today}`);
    },
  };
}
