// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Connection setup. Dates (`date`) are returned as "YYYY-MM-DD" strings,
 * matching the core's Day type; bytea values become plain Uint8Arrays.
 */
import postgres from "postgres";
import { Busy } from "@petitions/core";
import { inTurns, type InTurn } from "@petitions/core/turns";

export type Sql = postgres.Sql<Record<string, never>>;
/**
 * What running queries needs: the tagged template and its helpers. A pool, a reserved connection and a
 * transaction all have it; only a pool can begin a transaction, reserve a connection or end. Query code takes
 * this, so a transaction is passed as itself, never cast to a pool.
 */
export type SqlQueries = postgres.ISql<Record<string, never>>;

/** A row as postgres.js returns it where a query has no declared shape. */
export type Row = Record<string, unknown>;

const DATE_OID = 1082;

/** How long a request waits for what another holds: a lock, or a connection of a pool in use (`beginInTime`). */
const WAIT_SECONDS = 10;

/** A request's session on main or its public reader: a stuck statement, lock wait or transaction frees its connection. */
export const REQUEST_BOUNDS = {
  statement_timeout: "30s",
  lock_timeout: `${WAIT_SECONDS}s`,
  idle_in_transaction_session_timeout: "60s",
};

const poolTurns = new WeakMap<Sql, InTurn>();

/** At most one owner and one waiting caller per connection, before work reaches the driver. */
export function inDatabaseTurn<T>(sql: Sql, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const capacity = sql.options.max;
  const turn = poolTurns.get(sql) ?? inTurns(capacity, capacity);
  poolTurns.set(sql, turn);
  return turn(work, signal);
}

/**
 * `sql.begin`, refused (`Busy`) when no connection came free within `WAIT_SECONDS`: the work then never starts,
 * and the transaction it was waiting for rolls back empty.
 */
export function beginInTime<T>(sql: Sql, work: (transaction: SqlQueries) => Promise<T>): Promise<T> {
  const tooLate = () => new Busy("no database connection came free in time");
  return new Promise<T>((resolve, reject) => {
    const waiting = new AbortController();
    const deadline = setTimeout(() => {
      waiting.abort();
      reject(tooLate());
    }, WAIT_SECONDS * 1000);
    deadline.unref();
    inDatabaseTurn(
      sql,
      async () =>
        (await sql.begin(async (transaction) => {
          clearTimeout(deadline);
          if (waiting.signal.aborted) throw tooLate();
          return work(transaction);
        })) as T,
      waiting.signal,
    )
      .then(resolve, reject)
      .finally(() => clearTimeout(deadline));
  });
}

/** Lifts `REQUEST_BOUNDS` for the rest of the transaction: a migration or a publication may take longer. */
export const unbounded = (sql: SqlQueries) =>
  sql`select set_config('statement_timeout', '0', true), set_config('lock_timeout', '0', true),
    set_config('idle_in_transaction_session_timeout', '0', true)`;

/** The most rows one purge statement removes: a backlog drains over several ticks, none runs into the statement timeout. */
const PURGE_BATCH = 10_000;

/** Deletes the rows of `table` that meet `condition`, at most `PURGE_BATCH` of them (the next tick takes the rest). */
export const purgeSome = (sql: SqlQueries, table: string, condition: postgres.PendingQuery<postgres.Row[]>) =>
  sql`delete from ${sql(table)} where ctid in (
    select ctid from ${sql(table)} where ${condition} limit ${PURGE_BATCH})`;

export interface ConnectOptions {
  max?: number;
  schema?: string;
  connectTimeoutSeconds?: number;
  keepAliveSeconds?: number;
  /** Session settings sent at connect, such as `synchronous_commit`. */
  settings?: Record<string, string>;
}

export function connect(url: string, options: ConnectOptions = {}): Sql {
  // The session counts in UTC, as the code's clocks do, so `current_date` and "one day" in a query never depend on
  // where the database was installed. The site's day follows the administrator's zone: queries are passed it.
  const connection = {
    TimeZone: "UTC",
    ...options.settings,
    ...(options.schema ? { search_path: options.schema } : {}),
  };
  const sql = postgres(url, {
    max: options.max ?? 10,
    ...(options.connectTimeoutSeconds === undefined ? {} : { connect_timeout: options.connectTimeoutSeconds }),
    ...(options.keepAliveSeconds === undefined ? {} : { keep_alive: options.keepAliveSeconds }),
    onnotice: () => {},
    // Column names only: postgres.camel would also rewrite keys inside json values, turning a
    // credential id like "ab_9c" (a wraps key) into "ab9c".
    transform: { column: postgres.camel.column },
    types: {
      date: {
        to: DATE_OID,
        from: [DATE_OID],
        serialize: (value: string) => value,
        parse: (value: string) => value,
      },
    },
    connection,
  }) as unknown as Sql;
  sessions.set(sql, () => connect(url, { ...options, max: 1 }));
  return sql;
}

/** What `synchronous_standby_names` holds on this server: "" when no standby must acknowledge a commit. */
export async function synchronousStandbyNames(sql: SqlQueries): Promise<string> {
  const [row] = await sql<{ names: string }[]>`select current_setting('synchronous_standby_names') as names`;
  return row?.names ?? "";
}

/** How to open one more connection like each pool `connect` made. */
const sessions = new WeakMap<Sql, () => Sql>();

/**
 * A connection of its own, outside `pool`, for a session that holds a lock while the locked work runs on the
 * pool: a lock held on one of the pool's connections leaves the work one connection fewer, and none at all
 * with a pool of one. The caller ends it. Undefined for a pool `connect` did not make.
 */
export function sessionConnection(pool: Sql): Sql | undefined {
  return sessions.get(pool)?.();
}

/** A copy of a `bytea` value, never the driver's own buffer. Throws a `TypeError` for anything else. */
export function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  throw new TypeError("expected bytea");
}

export function optionalBytes(value: unknown): Uint8Array | null {
  return value === null || value === undefined ? null : bytes(value);
}

/** Rows per statement: well under PostgreSQL's 65,535 parameters, and bounded in bytes for large records. */
export function* chunks<T>(rows: readonly T[], size: number): Generator<T[]> {
  for (let start = 0; start < rows.length; start += size) yield rows.slice(start, start + size);
}
