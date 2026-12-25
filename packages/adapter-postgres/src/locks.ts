// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Every advisory lock the adapter takes: no other file names one.
 *
 * Advisory locks are database-wide, so every key carries the schema: separate schemas (test files) stay apart.
 *
 * The order. A transaction that waits for several of these locks takes them in the order of `LOCK_ORDER`, never
 * one listed before a lock it already holds: two transactions that keep to it cannot wait for each other.
 * Several locks of one kind (the logs of several petitions) are taken only by a transaction
 * that holds a lock listed earlier which admits it alone, or in ascending scope. A lock that is only tried,
 * and a session's lock, never wait, so they stand outside the order.
 *
 * Take the site-wide daily counts last.
 */
import type { SqlQueries } from "./connection.ts";

export const LOCK_ORDER = [
  // The main database.
  "schema-migrations",
  "instance-import",
  /** Exclusive for publication and whatever must not straddle a slot's end; shared for intake. */
  "anonymous-intake",
  /** Per group family, after the shared intake lock: admissions and migrations among themselves. */
  "membership-intake",
  /** Per group family: its generations. */
  "group-family",
  /** Per credential and day, after the petition's row lock. */
  "moderation-quota",
  "transparency-log",
  /** Per petition. */
  "submissions-log",
  /** Per request, then per mailbox, then per email domain. */
  "email-issuance",
  "email-quota",
  "email-domain-quota",
  "public-views",
] as const;

const key = (sql: SqlQueries, name: string, scope?: string) =>
  sql`hashtextextended(current_schema() || ${`:${scope === undefined ? name : `${name}:${scope}`}`}, 0)`;

/** Waits for the lock, which the transaction holds until it ends. */
export const lock = (sql: SqlQueries, kind: (typeof LOCK_ORDER)[number], scope?: string) =>
  sql`select pg_advisory_xact_lock(${key(sql, kind, scope)})`;

/** As `lock`, beside other shared holders and never beside an exclusive one. */
export const lockShared = (sql: SqlQueries, kind: "anonymous-intake") =>
  sql`select pg_advisory_xact_lock_shared(${key(sql, kind)})`;

const SESSION_LOCKS = {
  alone: { take: "pg_try_advisory_lock", release: "pg_advisory_unlock" },
  shared: { take: "pg_try_advisory_lock_shared", release: "pg_advisory_unlock_shared" },
} as const;
/** A lock a session holds until it gives it back or ends: alone, or beside other shared holders and never beside a lone one. */
export type SessionLock = { name: string; hold: keyof typeof SESSION_LOCKS };

/** Takes the lock if it is free; `sql` is one connection. */
export async function tryLockSession(sql: SqlQueries, { name, hold }: SessionLock): Promise<boolean> {
  const take = sql.unsafe(SESSION_LOCKS[hold].take);
  const [row] = await sql<{ locked: boolean }[]>`select ${take}(${key(sql, name)}) as locked`;
  return row?.locked === true;
}
export const unlockSession = (sql: SqlQueries, { name, hold }: SessionLock) =>
  sql`select ${sql.unsafe(SESSION_LOCKS[hold].release)}(${key(sql, name)})`;
