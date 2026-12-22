// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public listings: the explore page, the site's counts and its snapshot, and the summaries of an
 * author's and of recent petitions.
 */
import type { ExploreQuery, PetitionStore, PetitionSummary } from "@petitions/core";
import type { SqlQueries } from "./connection.ts";
import { type SummaryRow, toModeration } from "./petition-rows.ts";

/**
 * A petition's entries in the submissions log: its newest entry's number, as the log numbers them from 1 with
 * no gaps and never loses one. One index lookup, where counting reads every entry.
 */
const loggedSubmissions = (sql: SqlQueries) =>
  sql`coalesce((select max(seq) from submissions_log s where s.petition_id = p.id), 0)::int`;

export const SUMMARY_COLUMNS = (sql: SqlQueries) => sql`
  p.id, p.slug, p.title, p.summary, p.state, p.closes_on, p.adhesion_ends_on, p.published_on,
  p.moderation_hidden, p.signatures_blocked, p.removed_on, p.moderation_revision, p.locale,
  p.goals -> 'milestones' as milestones,
  ${loggedSubmissions(sql)} as submission_count`;

/** SQL twin of `isPublicPetition` in @petitions/core: keep the two in step. */
export const publicPetition = (sql: SqlQueries) =>
  sql`(p.state <> 'draft' and not p.moderation_hidden and p.removed_on is null)`;

/** The petitions whose public text matches `text`: the expression the public search index is on. */
export const textMatches = (sql: SqlQueries, text: string) => sql`p.search @@ plainto_tsquery('simple', ${text})`;

/** Signing is possible today: the SQL twin of `signingOpen` (for petitions already known to be public). */
export const signableOn = (sql: SqlQueries, today: string) =>
  sql`(not p.signatures_blocked and ((p.state = 'open' and p.closes_on >= ${today})
    or (p.state = 'adhesion' and p.adhesion_ends_on >= ${today})))`;

/** The day signing stops: `adhesion_ends_on` during adhesion, `closes_on` otherwise. */
const signingEnds = (sql: SqlQueries) =>
  sql`case when p.state = 'adhesion' then p.adhesion_ends_on else p.closes_on end`;

function exploreOrder(sql: SqlQueries, order: ExploreQuery["order"]) {
  switch (order) {
    case "momentum":
      // Petitions with no signatures in the last three days come after every one with some, as a declining but
      // active petition has a negative score. Among those with none, the score is ignored and the newest come first.
      return sql`(coalesce(s.received_3d, 0) > 0) desc, (case when s.received_3d > 0 then s.score end) desc nulls last, p.published_on desc nulls last, p.id`;
    case "received":
      return sql`coalesce(s.received_total, 0) desc, p.id`;
    case "closing":
      return sql`${signingEnds(sql)} asc, p.id`;
    case "title":
      // One collation for every deployment (ICU root): accents sort with their letter, whatever the database default.
      return sql`p.title collate "und-x-icu", p.id`;
    case "newest":
      return sql`p.published_on desc nulls last, p.id`;
  }
}

function toSummary(row: SummaryRow): PetitionSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    state: row.state,
    closesOn: row.closesOn,
    adhesionEndsOn: row.adhesionEndsOn,
    publishedOn: row.publishedOn,
    submissionCount: row.submissionCount,
    moderation: toModeration(row),
    ...(row.receivedRecently === undefined ? {} : { receivedRecently: row.receivedRecently }),
    ...(typeof row.locale === "string" ? { locale: row.locale } : {}),
    ...(Array.isArray(row.milestones)
      ? { milestones: (row.milestones as unknown[]).filter((value): value is number => typeof value === "number") }
      : {}),
  };
}

/** The listing in the site's language when the petition has a translation with both a title and a summary. */
export function translated(
  summary: PetitionSummary,
  translation: unknown,
  locale: string | undefined,
): PetitionSummary {
  if (!locale || typeof translation !== "object" || translation === null) return summary;
  const { title, summary: text } = translation as { title?: unknown; summary?: unknown };
  if (typeof title !== "string" || !title || typeof text !== "string" || !text) return summary;
  return { ...summary, title, summary: text, locale };
}

/** The queries behind the public listings, which `petitionQueries` spreads into the petition store. */
export function petitionExploreQueries(
  sql: SqlQueries,
): Pick<
  PetitionStore,
  | "explorePetitions"
  | "listPublicSlugs"
  | "publicStats"
  | "latestExploreSnapshotDay"
  | "exploreDayCounts"
  | "insertExploreSnapshotAndPrune"
  | "listPetitionsByAuthor"
  | "listRecentPublications"
> {
  return {
    async explorePetitions(query) {
      const status =
        query.status === "open"
          ? signableOn(sql, query.today)
          : query.status === "finished"
            ? sql`not ${signableOn(sql, query.today)}`
            : sql`true`;
      const text = query.text ? sql`and ${textMatches(sql, query.text)}` : sql``;
      const where = sql`where ${publicPetition(sql)} and ${status} ${text}`;
      const [{ total, snapshotDay } = { total: 0, snapshotDay: null }] = await sql<
        { total: number; snapshotDay: string | null }[]
      >`select count(*)::int as total, (select max(day) from explore_snapshot) as snapshot_day
        from petitions p ${where}`;
      // Visibility is checked here, at read time, whatever the snapshot holds.
      // The signed document's translation into the site's language, when the author made one.
      const translation = query.locale
        ? sql`, (select v.document::jsonb -> 'translations' -> ${query.locale}::text
            from petition_versions v where v.petition_id = p.id) as translation`
        : sql``;
      // A page past the last lists nothing: it is not read, so a made-up page number costs no sort and skip.
      const offset = (query.page - 1) * query.pageSize;
      const rows =
        offset >= total
          ? []
          : await sql<SummaryRow[]>`select ${SUMMARY_COLUMNS(sql)}, coalesce(s.received_3d, 0) as received_recently
          ${translation}
        from petitions p
        left join explore_snapshot s on s.petition_id = p.id and s.day = ${snapshotDay}
        ${where}
        order by ${exploreOrder(sql, query.order)}
        limit ${query.pageSize} offset ${offset}`;
      return {
        total,
        rows: rows.map((row) => translated(toSummary(row), row.translation, query.locale)),
        snapshotDay,
      };
    },
    async listPublicSlugs(limit) {
      const rows = await sql<{ slug: string }[]>`select p.slug from petitions p where ${publicPetition(sql)}
        order by p.published_on desc nulls last, p.id limit ${limit}`;
      return rows.map(({ slug }) => slug);
    },
    async publicStats(today) {
      const [row] = await sql<{ open: number; signatures: number; delivered: number }[]>`select
          count(*) filter (where ${signableOn(sql, today)})::int as open,
          count(*) filter (where p.delivered_on is not null)::int as delivered,
          coalesce(sum(${loggedSubmissions(sql)}), 0)::int as signatures
        from petitions p where ${publicPetition(sql)}`;
      return row ?? { open: 0, signatures: 0, delivered: 0 };
    },
    async latestExploreSnapshotDay() {
      const [row] = await sql<{ day: string | null }[]>`select max(day) as day from explore_snapshot`;
      return row?.day ?? null;
    },
    async exploreDayCounts(previousFrom, recentFrom, today) {
      return sql<{ petitionId: string; recent: number; previous: number; total: number }[]>`
        select p.id as petition_id,
          coalesce(sum(l.count) filter (where l.day >= ${recentFrom}), 0)::int as recent,
          coalesce(sum(l.count) filter (where l.day < ${recentFrom}), 0)::int as previous,
          ${loggedSubmissions(sql)} as total
        from petitions p
        left join submissions_log_days l on l.petition_id = p.id and l.day >= ${previousFrom} and l.day < ${today}
        where ${publicPetition(sql)}
        group by p.id`;
    },
    async insertExploreSnapshotAndPrune(day, rows, deleteBefore) {
      await sql`insert into explore_snapshot (day, petition_id, received_3d, received_prev_3d, received_total, score)
        select ${day}::date, * from unnest(
          ${rows.map((row) => row.petitionId)}::uuid[], ${rows.map((row) => row.recent)}::int[],
          ${rows.map((row) => row.previous)}::int[], ${rows.map((row) => row.total)}::int[],
          ${rows.map((row) => row.score)}::float8[])
        on conflict (day, petition_id) do nothing`;
      await sql`delete from explore_snapshot where day < ${deleteBefore}`;
    },
    async listPetitionsByAuthor(accountId) {
      const rows = await sql<SummaryRow[]>`select ${SUMMARY_COLUMNS(sql)} from petitions p
        where p.author_account_id = ${accountId} order by p.published_on desc`;
      return rows.map(toSummary);
    },
    async listRecentPublications(sinceDay, limit, offset = 0) {
      const rows = await sql<SummaryRow[]>`select ${SUMMARY_COLUMNS(sql)} from petitions p
        where p.published_on >= ${sinceDay} and p.state <> 'draft' order by p.published_on desc, p.id
        limit ${limit} offset ${offset}`;
      return rows.map(toSummary);
    },
  };
}
