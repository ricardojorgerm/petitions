// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Petition rows, the single immutable version row, and the change log. The public listings are in
 * `petition-explore.ts`, moderation and the administrator in `petition-moderation.ts`, and the row shapes and their
 * mappers in `petition-rows.ts`.
 */
import type { LifecycleFacts, PetitionStore } from "@petitions/core";
import { bytes, type SqlQueries } from "./connection.ts";
import { type PetitionChangesRow, type PetitionsRow, type PetitionVersionsRow, toPetition } from "./petition-rows.ts";
import { petitionExploreQueries } from "./petition-explore.ts";
import { clearPetitionPayload, petitionModerationQueries } from "./petition-moderation.ts";
export { publicPetition } from "./petition-explore.ts";

export function petitionQueries(sql: SqlQueries): PetitionStore {
  return {
    async getPetition(id) {
      // An id that is not a UUID names no petition; asking the database would be an error, not a miss.
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return undefined;
      const [row] = await sql<PetitionsRow[]>`select * from petitions where id = ${id}`;
      return row ? toPetition(row) : undefined;
    },
    async getPetitionBySlug(slug) {
      const [row] = await sql<PetitionsRow[]>`select * from petitions where slug = ${slug}`;
      return row ? toPetition(row) : undefined;
    },
    async lockPetition(id, mode) {
      const [row] =
        mode === "update"
          ? await sql<PetitionsRow[]>`select * from petitions where id = ${id} for update`
          : await sql<PetitionsRow[]>`select * from petitions where id = ${id} for share`;
      return row ? toPetition(row) : undefined;
    },
    async insertPetition(row) {
      await sql`insert into petitions (
          id, slug, state, current_version_hash, author_account_id, petition_public_key, eligible_group, guest_signatures,
          locale, title, summary, recipient, adhesion_days, reopen_allowed, published_on, closes_on, extended, closed_on,
          delivered_on, admitted_on, adhesion_ends_on, archived_on, purged_on, goals, privkey_wraps, reviewed_count)
        values (
          ${row.id}, ${row.slug}, ${row.state}, ${row.currentVersionHash}, ${row.authorAccountId}, ${row.petitionPublicKey},
          ${row.eligibleGroup}, ${row.guestSignatures}, ${row.locale}, ${row.title}, ${row.summary}, ${row.recipient}, ${row.adhesionDays}, ${row.reopenAllowed},
          ${row.publishedOn}, ${row.closesOn}, ${row.extended}, ${row.closedOn}, ${row.deliveredOn}, ${row.admittedOn},
          ${row.adhesionEndsOn}, ${row.archivedOn}, ${row.purgedOn}, ${JSON.stringify(row.goals)}::text::jsonb,
          ${JSON.stringify(row.privateKeyWraps)}::text::jsonb, ${row.reviewedCount ? JSON.stringify(row.reviewedCount) : null}::text::jsonb)`;
    },
    async updateLifecycle(id, facts: LifecycleFacts) {
      await sql`update petitions set
          state = ${facts.state}, published_on = ${facts.publishedOn}, closes_on = ${facts.closesOn},
          extended = ${facts.extended}, closed_on = ${facts.closedOn}, delivered_on = ${facts.deliveredOn},
          admitted_on = ${facts.admittedOn}, adhesion_ends_on = ${facts.adhesionEndsOn},
          archived_on = ${facts.archivedOn}, purged_on = ${facts.purgedOn}
        where id = ${id}`;
    },
    async updateReviewedCount(id, reviewedCount) {
      await sql`update petitions set reviewed_count = ${JSON.stringify(reviewedCount)}::text::jsonb where id = ${id}`;
    },
    purgePetitionData: (id) => clearPetitionPayload(sql, id),
    async slugExists(slug) {
      const [row] = await sql`select 1 from petitions where slug = ${slug}`;
      return row !== undefined;
    },
    async listDuePetitionIds({ today, closedThrough, archivedThrough }, limit) {
      // The SQL twin of `dueTransition` in @petitions/core, one index per branch (petitions_due_*).
      const rows = await sql<{ id: string }[]>`select id from petitions
        where removed_on is null and ((state = 'open' and closes_on < ${today})
          or (state = 'adhesion' and adhesion_ends_on < ${today})
          or (state = 'closed' and closed_on <= ${closedThrough})
          or (state = 'archived' and archived_on <= ${archivedThrough}))
        limit ${limit}`;
      return rows.map((row) => row.id);
    },
    async updateGoals(petitionId, goals) {
      await sql`update petitions set goals=${JSON.stringify(goals)}::text::jsonb where id=${petitionId}`;
    },
    async redactPetitionUpdate(petitionId, seq) {
      const redacted = JSON.stringify({ redacted: true });
      await sql`update petition_changes set content=${redacted} where petition_id=${petitionId} and seq=${seq} and kind='petition-update'`;
    },
    async insertPetitionVersion(row) {
      await sql`insert into petition_versions (petition_id, version_hash, document, publish_evidence, day)
        values (${row.petitionId}, ${row.versionHash}, ${row.document}, ${row.publishEvidence}, ${row.day})`;
    },
    async getPetitionVersion(petitionId) {
      const [row] = await sql<PetitionVersionsRow[]>`select * from petition_versions where petition_id = ${petitionId}`;
      if (!row) return undefined;
      return {
        petitionId: row.petitionId,
        versionHash: bytes(row.versionHash),
        document: row.document,
        publishEvidence: row.publishEvidence,
        day: row.day,
      };
    },
    async insertPetitionChange(row) {
      await sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
        values (${row.petitionId},
          (select coalesce(max(seq), 0) + 1 from petition_changes where petition_id = ${row.petitionId}),
          ${row.day}, ${row.kind}, ${row.content}, ${row.evidence})`;
    },
    async lastChangeSeq(petitionId) {
      const [row] = await sql<{ last: number }[]>`select coalesce(max(seq), 0)::int as last
        from petition_changes where petition_id = ${petitionId}`;
      return row!.last;
    },
    async countPetitionChanges(petitionId, kind, day) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from petition_changes
        where petition_id = ${petitionId} and kind = ${kind} and day = ${day}`;
      return row!.count;
    },
    async listPetitionChanges(petitionId) {
      return sql<
        PetitionChangesRow[]
      >`select * from petition_changes where petition_id = ${petitionId} order by seq`.then((rows) =>
        rows.map((row) => ({
          petitionId: row.petitionId,
          seq: row.seq,
          day: row.day,
          kind: row.kind,
          content: row.content,
          evidence: row.evidence,
        })),
      );
    },
    ...petitionExploreQueries(sql),
    ...petitionModerationQueries(sql),
  };
}
