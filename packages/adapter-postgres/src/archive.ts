// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The PostgreSQL archive reads and writes that preserve archive-specific facts. */
import type { ArchiveStore } from "@petitions/core";
import { ARCHIVE_EXCLUDED, ARCHIVE_RESET_TABLES, type ArchiveKind, type ArchiveRecords } from "@petitions/core/archive";
import type postgres from "postgres";
import { toAccount, toCredential, toKeyring, toProfile } from "./accounts.ts";
import { bytes, optionalBytes, type Sql, type SqlQueries, type Row } from "./connection.ts";
import { toGeneration, toRoot, type GroupRootsTableRow, type GroupsTableRow } from "./groups.ts";
import { type PetitionsRow, toModerationAction } from "./petition-rows.ts";
import { publicSchema, quoteIdentifier } from "./public-schema.ts";
import { toLimitChange } from "./support.ts";
import { epochsWithKeys, toKey } from "./tickets.ts";
import { lock } from "./locks.ts";

/** The live tables each kind is read from. */
export const ARCHIVE_KIND_TABLES: { readonly [K in ArchiveKind]: readonly string[] } = {
  retiredLog: ["transparency_log_retired"],
  log: ["transparency_log"],
  queuedLog: ["transparency_queue"],
  account: ["accounts"],
  credential: ["credentials"],
  keyring: ["keyrings"],
  profile: ["author_profiles"],
  blob: ["vaults", "drafts"],
  administrator: ["administrator"],
  deletedAccount: ["deleted_accounts"],
  group: ["groups"],
  groupChange: ["group_roots", "identity_commitments"],
  pendingCommitment: ["identity_commitments"],
  ticketEpoch: ["ticket_keys", "ticket_epoch_keys"],
  spentTicket: ["spent_tickets"],
  spentAdmission: ["spent_admissions"],
  spentAllowance: ["allowance_spent"],
  petition: ["petitions", "petition_versions"],
  petitionChange: ["petition_changes"],
  removal: ["removals"],
  moderationAction: ["moderation_actions"],
  limitChange: ["limit_changes"],
  limits: ["site_limits"],
  report: ["reports"],
  submission: ["submissions"],
  withdrawalNotice: ["withdrawal_notices"],
  retrieval: ["retrievals"],
  signatureLog: ["submissions_log"],
  queuedSignatureLog: ["submissions_log_queue"],
};

/** Live relations covered by the archive reader. */
export const ARCHIVE_TABLES: readonly string[] = [...new Set(Object.values(ARCHIVE_KIND_TABLES).flat())];

/** What in a table the migrations did not seed (`001_release.sql`): a database holding only seeded rows holds no data. */
const BEYOND_SEED = new Map([
  ["site_limits", "revision <> 0 or limit_values <> '{}'::jsonb"],
  ["groups", "id <> 'members' or overlap_until is not null or closed_at is not null"],
]);

/** Main's tables of the scratch family, which no archive carries, and which pair with the budgets an import empties. */
const SCRATCH_FAMILY_TABLES = ["scratch_migration_places"];

/** The seeded rows an archive does not carry, which `clear` puts back as the migrations write them. */
const SEEDS = [
  "insert into publication_state (singleton, cutoff, slot_minutes) values (true, 'epoch', 15)",
  "insert into site_limits (id) values (1)",
];

type OnBadRow = (error: unknown) => void;
type Readers = { [K in ArchiveKind]: (onBadRow?: OnBadRow) => AsyncIterable<ArchiveRecords[K]> };

const rethrow: OnBadRow = (error) => {
  throw error;
};

async function* stream<T extends object, U>(
  query: postgres.PendingQuery<T[]>,
  map: (row: T) => U,
  onBadRow: OnBadRow = rethrow,
): AsyncGenerator<U> {
  for await (const batch of query.cursor(500))
    for (const row of batch) {
      let record: U;
      try {
        record = map(row);
      } catch (error) {
        onBadRow(error);
        continue;
      }
      yield record;
    }
}

function readRows<T extends object>(query: postgres.PendingQuery<T[]>): AsyncGenerator<T> {
  return stream(query, (row) => row);
}

function safeInteger(value: unknown): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`archive integer exceeds supported precision: ${String(value)}`);
  return number;
}

type JoinedPetition = PetitionsRow & { document: string | null; publishEvidence: string; day: string | null };
function toArchivePetition(row: JoinedPetition): ArchiveRecords["petition"] {
  if (row.day === null) throw new Error(`petition ${row.id} has no version`);
  return {
    id: row.id,
    slug: row.slug,
    state: row.state,
    publishedOn: row.publishedOn,
    closesOn: row.closesOn,
    extended: row.extended,
    closedOn: row.closedOn,
    deliveredOn: row.deliveredOn,
    admittedOn: row.admittedOn,
    adhesionEndsOn: row.adhesionEndsOn,
    archivedOn: row.archivedOn,
    purgedOn: row.purgedOn,
    removedOn: row.removedOn,
    goals: row.goals,
    privateKeyWraps: row.privkeyWraps,
    reviewedCount: row.reviewedCount,
    version: { document: row.document, publishEvidence: row.publishEvidence, day: row.day },
    ...(row.removedOn === null
      ? {}
      : {
          erased: {
            currentVersionHash: bytes(row.currentVersionHash),
            authorAccountId: row.authorAccountId,
            petitionPublicKey: bytes(row.petitionPublicKey),
            eligibleGroup: row.eligibleGroup,
            guestSignatures: row.guestSignatures,
            locale: row.locale,
            adhesionDays: row.adhesionDays,
            reopenAllowed: row.reopenAllowed,
          },
        }),
  };
}

function readers(sql: SqlQueries): Readers {
  return {
    retiredLog: (onBadRow) =>
      stream(
        sql<(Omit<ArchiveRecords["retiredLog"], "seq"> & { seq: string })[]>`
      select generation, seq, day, kind, petition_id, payload, entry_hash from transparency_log_retired
      order by generation, seq`,
        (row) => ({ ...row, seq: safeInteger(row.seq), entryHash: bytes(row.entryHash) }),
        onBadRow,
      ),
    log: (onBadRow) =>
      stream(
        sql<(Omit<ArchiveRecords["log"], "seq"> & { seq: string })[]>`
      select seq, day, kind, petition_id, payload, entry_hash from transparency_log order by seq`,
        (row) => ({ ...row, seq: safeInteger(row.seq), entryHash: bytes(row.entryHash) }),
        onBadRow,
      ),
    queuedLog: () =>
      readRows(sql<ArchiveRecords["queuedLog"][]>`
      select id, slot_no, slot_minutes, day, kind, petition_id, payload from transparency_queue order by id`),
    account: (onBadRow) =>
      stream(sql<Row[]>`select id, user_handle, created_day from accounts order by id`, toAccount, onBadRow),
    credential: (onBadRow) =>
      stream(
        sql<Row[]>`
      select id, account_id, public_key, counter, counter_assertion, transports, prf_capable, created_day
      from credentials order by id`,
        toCredential,
        onBadRow,
      ),
    keyring: (onBadRow) =>
      stream(
        sql<Row[]>`
      select account_id, encrypted_keyring, passkey_wraps, recovery_wrap, recovery_public_key, write_public_key, updated_day, revision
      from keyrings order by account_id`,
        toKeyring,
        onBadRow,
      ),
    profile: (onBadRow) =>
      stream(
        sql<Row[]>`
      select account_id, handle, display_name, bio, website, contact, contact_relay, member_since
      from author_profiles order by account_id`,
        toProfile,
        onBadRow,
      ),
    blob: (onBadRow) =>
      stream(
        sql<(Omit<ArchiveRecords["blob"], "revision"> & { revision: string })[]>`
      select 'vault' as kind, account_id, blob_id, data, updated_day, revision from vaults
      union all
      select 'draft' as kind, account_id, blob_id, data, updated_day, revision from drafts
      order by kind, account_id, blob_id`,
        (row) => ({ ...row, revision: safeInteger(row.revision), data: bytes(row.data) }),
        onBadRow,
      ),
    administrator: () =>
      readRows(sql<ArchiveRecords["administrator"][]>`
      select account_id, setup_pending, setup_expires_at from administrator order by singleton`),
    deletedAccount: (onBadRow) =>
      stream(
        sql<{ accountMac: Uint8Array }[]>`
      select account_mac from deleted_accounts order by account_mac`,
        (row) => ({ accountMac: bytes(row.accountMac) }),
        onBadRow,
      ),
    group: (onBadRow) =>
      stream(
        sql<(GroupsTableRow & { startedBy: string | null; evidence: string | null })[]>`
      select id, family, generation, opened_at, overlap_until, close_at_size, closed_at, started_by, evidence
      from groups order by id`,
        (row) => ({ ...toGeneration(row), startedBy: row.startedBy, evidence: row.evidence }),
        onBadRow,
      ),
    groupChange: (onBadRow) =>
      stream(
        sql<(Omit<GroupRootsTableRow, "groupId"> & { groupId: string | null; added: string[] })[]>`
      select r.group_id, r.batch_no, r.root, r.size, r.slot_no, r.slot_minutes, r.logged,
        coalesce(c.added, '{}'::text[]) as added
      from group_roots r
      full join (
        select group_id, batch_no, array_agg(commitment order by commitment) as added
        from identity_commitments where batch_no is not null group by group_id, batch_no
      ) c using (group_id, batch_no)
      order by coalesce(r.group_id, c.group_id), coalesce(r.batch_no, c.batch_no)`,
        (row) => {
          const { groupId } = row;
          if (groupId === null) throw new Error("applied commitments have no group root");
          return { ...toRoot({ ...row, groupId }), logged: row.logged, added: row.added };
        },
        onBadRow,
      ),
    pendingCommitment: () =>
      readRows(sql<ArchiveRecords["pendingCommitment"][]>`
      select group_id, commitment from identity_commitments where batch_no is null order by group_id, commitment`),
    ticketEpoch: (onBadRow) => stream(sql<Row[]>`${epochsWithKeys(sql)} order by t.epoch_id`, toKey, onBadRow),
    spentTicket: () =>
      readRows(sql<ArchiveRecords["spentTicket"][]>`
      select ticket_hash, epoch_id from spent_tickets order by ticket_hash`),
    spentAdmission: () =>
      readRows(sql<ArchiveRecords["spentAdmission"][]>`
      select token_hash, epoch_id from spent_admissions order by token_hash`),
    spentAllowance: () =>
      readRows(sql<ArchiveRecords["spentAllowance"][]>`
      select epoch_id, tag_hash, batch_hash from allowance_spent order by epoch_id, tag_hash`),
    petition: (onBadRow) =>
      stream(
        sql<JoinedPetition[]>`
      select p.id, p.slug, p.state, p.current_version_hash, p.author_account_id,
        p.petition_public_key, p.eligible_group, p.guest_signatures, p.locale, p.adhesion_days,
        p.reopen_allowed, p.published_on, p.closes_on, p.extended, p.closed_on, p.delivered_on,
        p.admitted_on, p.adhesion_ends_on, p.archived_on, p.purged_on, p.removed_on, p.goals,
        p.privkey_wraps, p.reviewed_count, v.document, v.publish_evidence, v.day
      from petitions p left join petition_versions v on v.petition_id = p.id order by p.id`,
        toArchivePetition,
        onBadRow,
      ),
    petitionChange: () =>
      readRows(sql<ArchiveRecords["petitionChange"][]>`
      select petition_id, seq, day, kind, content, evidence from petition_changes order by petition_id, seq`),
    removal: () =>
      readRows(sql<ArchiveRecords["removal"][]>`
      select petition_id, removal_id, day from removals order by petition_id`),
    moderationAction: (onBadRow) =>
      stream(
        sql<Parameters<typeof toModerationAction>[0][]>`
      select id, petition_id, action, category, policy_version, note, actor, credential_id, evidence, revision,
        day, nonce_hash, request_hash from moderation_actions order by petition_id, revision, id`,
        toModerationAction,
        onBadRow,
      ),
    limitChange: (onBadRow) =>
      stream(
        sql<Row[]>`
      select id, limit_values, revision, credential_id, evidence, day, nonce_hash, request_hash
      from limit_changes order by id`,
        toLimitChange,
        onBadRow,
      ),
    limits: () =>
      readRows(sql<ArchiveRecords["limits"][]>`
      select limit_values as "values", revision from site_limits order by id`),
    report: () =>
      readRows(sql<ArchiveRecords["report"][]>`
      select id, petition_id, reason, details, day, from_author, status, closed_on, action_id from reports order by id`),
    submission: (onBadRow) =>
      stream(
        sql<ArchiveRecords["submission"][]>`
      select id, petition_id, version_hash, ciphertext, sealed_statement, submission_hash, export_no, received_day
      from submissions order by id`,
        (row) => ({
          ...row,
          versionHash: bytes(row.versionHash),
          submissionHash: bytes(row.submissionHash),
          ciphertext: optionalBytes(row.ciphertext),
          sealedStatement: optionalBytes(row.sealedStatement),
        }),
        onBadRow,
      ),
    withdrawalNotice: (onBadRow) =>
      stream(
        sql<ArchiveRecords["withdrawalNotice"][]>`
      select id, petition_id, sealed_statement, export_no, received_day, slot_no, slot_minutes
      from withdrawal_notices order by id`,
        (row) => ({ ...row, sealedStatement: optionalBytes(row.sealedStatement) }),
        onBadRow,
      ),
    retrieval: (onBadRow) =>
      stream(
        sql<ArchiveRecords["retrieval"][]>`
      select petition_id, export_no, kind, submission_count, notice_count, comparison_count, author_assertion,
        resume_token_hash, resume_expires, day from retrievals order by petition_id, export_no`,
        (row) => ({ ...row, resumeTokenHash: optionalBytes(row.resumeTokenHash) }),
        onBadRow,
      ),
    signatureLog: () =>
      readRows(sql<ArchiveRecords["signatureLog"][]>`
      select petition_id, seq, ciphertext_hash, entry_hash, day from submissions_log order by petition_id, seq`),
    queuedSignatureLog: () =>
      readRows(sql<ArchiveRecords["queuedSignatureLog"][]>`
      select petition_id, ciphertext_hash, slot_no, slot_minutes, day
      from submissions_log_queue order by petition_id, ciphertext_hash, slot_no, slot_minutes, day`),
  };
}

export async function appliedMigrations(sql: SqlQueries): Promise<string[]> {
  return (await sql<{ name: string }[]>`select name from schema_migrations order by name`).map((row) => row.name);
}

/** The migrations applied, none on a database the ledger was never created in. */
export async function appliedMigrationsOrNone(sql: SqlQueries): Promise<string[]> {
  const [ledger] = await sql`select to_regclass('schema_migrations') is not null as present`;
  return ledger?.present ? appliedMigrations(sql) : [];
}

/** Families that hold intake (`intake_`, `scratch_`): never archived. */
const UNARCHIVED_FAMILIES = /^(?:intake|scratch)_/;

/**
 * Application tables in the current schema that no one accounts for: not read by a core kind, not named as left
 * out, not in an unarchived family, and not among `declared` (the configured modules' tables). Each says whether
 * it holds rows, which an export would then leave out.
 */
export async function unaccountedTables(
  sql: SqlQueries,
  declared: readonly string[] = [],
): Promise<{ table: string; holdsRows: boolean }[]> {
  const accounted = new Set<string>([...ARCHIVE_TABLES, ...ARCHIVE_EXCLUDED, ...declared, "schema_migrations"]);
  const tables = (
    await sql<{ name: string }[]>`select tablename as name from pg_tables
      where schemaname = current_schema() order by tablename`
  )
    .map(({ name }) => name)
    .filter((name) => !accounted.has(name) && !UNARCHIVED_FAMILIES.test(name));
  const unaccounted: { table: string; holdsRows: boolean }[] = [];
  for (const table of tables) {
    const [row] = await sql<{ used: boolean }[]>`select exists (select 1 from ${sql(table)}) as used`;
    unaccounted.push({ table, holdsRows: row?.used === true });
  }
  return unaccounted;
}

/**
 * A table as PostgreSQL holds it, for data the archive's records do not carry: its columns with their types, and
 * each row as `row_to_json` text, which keeps every value as it is stored (bytea as `\x…`, instants to the
 * microsecond) without mapping a type.
 */
export async function rawTable(sql: SqlQueries, table: string) {
  const columns = await sql<{ name: string; type: string }[]>`
    select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute
    where attrelid = to_regclass(quote_ident(${table})) and attnum > 0 and not attisdropped order by attnum`;
  const rows = stream(
    sql<{ row: string }[]>`select row_to_json(t)::text as row from ${sql(table)} t`,
    ({ row }) => row,
  );
  return { columns: columns.map(({ name, type }) => ({ name, type })), rows };
}

/** A read-only snapshot transaction; a savepoint in it isolates one read's failure from the reads after it. */
type Snapshot = postgres.TransactionSql<Record<string, never>>;

/** One consistent snapshot for all archive kinds and other export reads. */
export async function withSnapshot<T>(
  sql: Sql,
  work: (archive: ArchiveStore, snapshot: Snapshot) => Promise<T>,
): Promise<T> {
  return (await sql.begin("isolation level repeatable read read only", async (tx) =>
    work(archiveQueries(tx), tx),
  )) as T;
}

export async function lockArchive(sql: SqlQueries): Promise<void> {
  await lock(sql, "instance-import");
}

export function archiveQueries(sql: SqlQueries): ArchiveStore {
  const queries = readers(sql);
  const blobRevision = async (): Promise<number> => {
    const [row] = await sql<{ lastValue: string }[]>`select last_value from blob_revisions`;
    return safeInteger(row?.lastValue);
  };
  return {
    read: (kind, onBadRow) => queries[kind](onBadRow),
    blobRevision,
    async holdsData() {
      const tables = await sql<{ name: string }[]>`select tablename as name from pg_tables
        where schemaname = current_schema() and tablename in ${sql([...ARCHIVE_TABLES])}`;
      const present = new Set(tables.map(({ name }) => name));
      const checks = ARCHIVE_TABLES.filter((table) => present.has(table)).map(
        (table) => `select 1 from ${table} where ${BEYOND_SEED.get(table) ?? "true"}`,
      );
      if (!checks.length) return false;
      const [row] = await sql.unsafe<{ used: boolean }[]>(`select exists (${checks.join(" union all ")}) as used`);
      return row?.used === true;
    },
    async clear(moduleTables) {
      const { public: publicSchemaName } = await publicSchema(sql);
      const derived = (
        await sql<{ name: string }[]>`select quote_ident(schemaname) || '.' || quote_ident(tablename) as name
          from pg_tables
          where schemaname = ${publicSchemaName} or (schemaname = current_schema() and tablename like 'intake\\_%')`
      ).map((row) => row.name);
      const modules = moduleTables.map(quoteIdentifier);
      await sql.unsafe(
        `truncate table ${[...ARCHIVE_TABLES, ...ARCHIVE_RESET_TABLES, ...SCRATCH_FAMILY_TABLES, ...derived, ...modules].join(", ")}`,
      );
      for (const seed of SEEDS) await sql.unsafe(seed);
    },
    async restoreGroup(row) {
      await sql`insert into groups (id, family, generation, opened_at, overlap_until, close_at_size, closed_at, started_by, evidence)
        values (${row.groupId}, ${row.family}, ${row.generation}, ${row.openedAt}, ${row.overlapUntil}, ${row.closeAtSize},
          ${row.closedAt}, ${row.startedBy}, ${row.evidence})
        on conflict (id) do update set family = excluded.family, generation = excluded.generation,
          opened_at = excluded.opened_at, overlap_until = excluded.overlap_until, close_at_size = excluded.close_at_size,
          closed_at = excluded.closed_at, started_by = excluded.started_by, evidence = excluded.evidence`;
    },
    async restoreReport(row) {
      await sql`insert into reports (id, petition_id, reason, details, day, from_author, status, closed_on, action_id)
        values (${row.id}, ${row.petitionId}, ${row.reason}, ${row.details}, ${row.day}, ${row.fromAuthor},
          ${row.status}, ${row.closedOn}, ${row.actionId})`;
    },
    async restoreBlob(row) {
      const table = row.kind === "vault" ? "vaults" : "drafts";
      await sql`insert into ${sql(table)} (account_id, blob_id, data, updated_day, revision)
        values (${row.accountId}, ${row.blobId}, ${row.data}, ${row.updatedDay}, ${row.revision})`;
    },
    async restoreRetiredLogEntry(row) {
      await sql`insert into transparency_log_retired (generation, seq, day, kind, petition_id, payload, entry_hash)
        values (${row.generation}, ${row.seq}, ${row.day}, ${row.kind}, ${row.petitionId}, ${row.payload}, ${row.entryHash})`;
    },
    async advanceBlobRevisions(revision) {
      const next = safeInteger(Math.max(await blobRevision(), revision) + 1);
      // RESTART, unlike setval, rolls back if the import fails.
      await sql.unsafe(`alter sequence blob_revisions restart with ${next}`);
    },
  };
}
