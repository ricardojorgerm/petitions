// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Each column must be published or given a typed blank value. An unlisted column blocks the projection. */
import type { SqlQueries } from "./connection.ts";

/** An empty value for a withheld column, as SQL. */
type Blank = string;

const nothing: Blank = "null";

interface PublishedTable {
  published: readonly string[];
  withheld?: Readonly<Record<string, Blank>>;
  /** Published columns read as empty while `when` (SQL over the row) says their petition is hidden. */
  hidden?: { when: string; blank: readonly string[] };
  /** The rows a public read sees, as SQL over the row; every row when absent. */
  rows?: string;
  /** Published as a copy that publication refreshes, rather than as a view of the live table. */
  copied?: boolean;
}

const PETITION_HIDDEN = "petition_id in (select id from petitions where moderation_hidden)";

const PUBLISHED_COLUMNS = {
  petitions: {
    published: [
      "id",
      "slug",
      "state",
      "current_version_hash",
      "author_account_id",
      "petition_public_key",
      "eligible_group",
      "locale",
      "title",
      "summary",
      "recipient",
      "adhesion_days",
      "published_on",
      "closes_on",
      "extended",
      "closed_on",
      "delivered_on",
      "admitted_on",
      "adhesion_ends_on",
      "archived_on",
      "purged_on",
      "goals",
      "reviewed_count",
      "search",
      "reopen_allowed",
      "moderation_hidden",
      "signatures_blocked",
      "removed_on",
      "moderation_revision",
      "guest_signatures",
    ],
    // The author's wrapped private key.
    withheld: { privkey_wraps: "'[]'" },
    hidden: { when: "moderation_hidden", blank: ["title", "summary", "recipient", "search"] },
    // A draft is the author's alone.
    rows: "state <> 'draft'",
  },
  petition_versions: {
    published: ["petition_id", "version_hash", "document", "publish_evidence", "day"],
    hidden: { when: PETITION_HIDDEN, blank: ["document"] },
  },
  petition_changes: {
    published: ["petition_id", "seq", "day", "kind", "content", "evidence"],
    hidden: { when: PETITION_HIDDEN, blank: ["content"] },
  },
  author_profiles: {
    published: ["account_id", "handle", "display_name", "bio", "website", "contact_relay", "member_since", "contact"],
  },
  groups: {
    published: ["id", "family", "generation", "opened_at", "overlap_until", "close_at_size", "closed_at"],
    // Who opened a generation, and the evidence of it, stay with the administrator.
    withheld: { started_by: nothing, evidence: nothing },
    copied: true,
  },
  ticket_keys: { published: ["epoch_id", "issue_from", "issue_until", "redeem_until", "protocol", "destroyed"] },
  ticket_epoch_keys: {
    published: ["epoch_id", "purpose", "public_key_spki"],
    // The sealed private halves; whether an epoch still holds them is its own `destroyed`.
    withheld: { private_key_sealed: nothing },
  },
  limit_changes: {
    published: ["id", "revision", "credential_id", "evidence", "day", "nonce_hash", "request_hash", "limit_values"],
  },
  retrievals: {
    published: ["petition_id", "export_no", "kind", "submission_count", "author_assertion", "day", "comparison_count"],
    // The author's token to resume a retrieval, and how many withdrawals the list held.
    withheld: { resume_token_hash: nothing, resume_expires: nothing, notice_count: nothing },
  },
  explore_snapshot: {
    published: ["day", "petition_id", "received_3d", "received_prev_3d", "received_total", "score"],
  },
} as const satisfies Record<string, PublishedTable>;

type ProjectedTable = keyof typeof PUBLISHED_COLUMNS;
const PROJECTED_TABLES = Object.keys(PUBLISHED_COLUMNS) as ProjectedTable[];
/** The tables published as views of the live ones: a change to them is public at once. */
export const VIEWED_TABLES = PROJECTED_TABLES.filter((table) => !(PUBLISHED_COLUMNS[table] as PublishedTable).copied);

/** A table's columns, quoted and in order, the select list that gives each to a public read, and its row filter. */
interface PublishedColumns {
  columns: string[];
  values: string[];
  where: string;
}

/**
 * What a public read is given of `sql`'s live `table`, column by column: a published column as it is, a
 * withheld one as its blank. Throws for a column the lists do not name.
 */
export async function publishedColumns(sql: SqlQueries, table: ProjectedTable): Promise<PublishedColumns> {
  const rows = await sql<{ attname: string; type: string }[]>`select attname, format_type(atttypid, atttypmod) as type
    from pg_attribute where attrelid = ${table}::regclass and attnum > 0 and not attisdropped order by attnum`;
  const { published, withheld = {}, hidden, rows: publicRows } = PUBLISHED_COLUMNS[table] as PublishedTable;
  return {
    columns: rows.map((row) => `"${row.attname}"`),
    where: publicRows ? ` where ${publicRows}` : "",
    values: rows.map(({ attname, type }) => {
      if (hidden?.blank.includes(attname)) return `case when ${hidden.when} then ''::${type} else "${attname}" end`;
      if (published.includes(attname)) return `"${attname}"`;
      if (!Object.hasOwn(withheld, attname))
        throw new Error(`${table}.${attname} is neither published nor withheld (published-columns.ts)`);
      return `${withheld[attname]}::${type}`;
    }),
  };
}
