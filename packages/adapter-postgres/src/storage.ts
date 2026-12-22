// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The Storage port over PostgreSQL. Transactions use READ COMMITTED with explicit row locks (FOR UPDATE for
 * transitions and retrieval, FOR SHARE for submissions and notices) and transaction-scoped advisory locks for the
 * hash-chained logs. Scheduler jobs use a session advisory lock on a connection outside the pool.
 */
import { Busy, StorageConflict, type ConflictKey, type Storage, type StorageOperations } from "@petitions/core";
import { beginInTime, sessionConnection, type Sql, type SqlQueries } from "./connection.ts";
import { accountQueries } from "./accounts.ts";
import { budgetQueries } from "./budgets.ts";
import { groupQueries, transparencyQueries } from "./groups.ts";
import { petitionQueries } from "./petitions.ts";
import { retrievalQueries, submissionQueries } from "./submissions.ts";
import { sharedListQueries } from "./shared-lists.ts";
import { supportQueries } from "./support.ts";
import { ticketQueries } from "./tickets.ts";
import { type SessionLock, tryLockSession, unlockSession } from "./locks.ts";

/** The unique constraints a service answers a conflict on, by what they are for. Any other is an error. */
const CONFLICT_KEYS: Readonly<Record<string, ConflictKey>> = {
  author_profiles_handle_key: "profile-handle",
  credentials_pkey: "passkey",
  keyrings_recovery_public_key_digest_key: "recovery-key",
  accounts_pkey: "account",
  accounts_user_handle_key: "account",
};

/** Where a storage made here keeps what it runs its queries on. A copy of the storage carries it too. */
const QUERIES = Symbol("queries");
/** Where it keeps what runs once its transaction has committed (`afterCommit`). */
const AFTER_COMMIT = Symbol("after commit");
type Step = () => Promise<void>;
type OnQueries = { [QUERIES]: SqlQueries; [AFTER_COMMIT]: (step: Step) => Promise<void> };
const runNow = (step: Step) => step();

/** Storage over `sql`; `afterCommit` takes each step to run once its transaction commits (outside one: now). */
export function createTransactionStorage(sql: SqlQueries, afterCommit = runNow): StorageOperations {
  const storage: StorageOperations & OnQueries = {
    ...petitionQueries(sql),
    ...submissionQueries(sql),
    ...retrievalQueries(sql),
    ...sharedListQueries(sql),
    ...transparencyQueries(sql),
    ...groupQueries(sql),
    ...ticketQueries(sql),
    ...supportQueries(sql),
    ...budgetQueries(sql),
    ...accountQueries(sql),
    [QUERIES]: sql,
    [AFTER_COMMIT]: afterCommit,
  };
  return storage;
}

/** Main as `storage` reads it: inside its transaction when it is one's, so a read made here sees what it sees. */
export function queriesOf(storage: StorageOperations): SqlQueries {
  const queries = (storage as Partial<OnQueries>)[QUERIES];
  if (!queries) throw new Error("this storage is not PostgreSQL's");
  return queries;
}

/**
 * Runs `step` once the transaction `storage` reads main through has committed, and its caller is answered only after
 * it; at once when `storage` is not in a transaction of its own. A step that fails fails the caller, the commit stands.
 */
export function afterCommit(storage: StorageOperations, step: Step): Promise<void> {
  const later = (storage as Partial<OnQueries>)[AFTER_COMMIT];
  if (!later) throw new Error("this storage is not PostgreSQL's");
  return later(step);
}

export function createPostgresStorage(sql: Sql): Storage {
  return {
    ...createTransactionStorage(sql),
    async transaction<T>(work: (transaction: StorageOperations) => Promise<T>): Promise<T> {
      const committed: Step[] = [];
      const later = async (step: Step) => void committed.push(step);
      try {
        const result = await beginInTime(sql, async (transaction) => {
          const result = await work(createTransactionStorage(transaction, later));
          // A refusal (a Result with ok: false) leaves nothing behind: whatever ran before it rolls back.
          if (isRefusal(result)) throw new RolledBack(result);
          return result;
        });
        await Promise.all(committed.map((step) => step()));
        return result;
      } catch (error) {
        if (error instanceof RolledBack) return error.result as T;
        // 23505: unique_violation; 55P03: lock_not_available, a lock still held at the request's `lock_timeout`.
        const { code, constraint_name: constraint } = error as { code?: unknown; constraint_name?: string };
        const key = code === "23505" && constraint !== undefined ? CONFLICT_KEYS[constraint] : undefined;
        if (key) throw new StorageConflict(key);
        if (code === "55P03") throw new Busy("a lock main holds did not come free in time");
        throw error;
      }
    },
    transactionsAtOnce: sql.options.max,
    withAdvisoryLock: (name, work) => whileSessionLocked(sql, { name, hold: "alone" }, work),
  };
}

/** Runs `work` while a connection of its own holds `lock`; when the lock is not free, runs and answers nothing. */
export async function whileSessionLocked<T>(sql: Sql, lock: SessionLock, work: () => Promise<T>) {
  const own = sessionConnection(sql);
  const pooled = own ? undefined : await sql.reserve();
  const reserved: SqlQueries = own ?? pooled!;
  try {
    if (!(await tryLockSession(reserved, lock))) return undefined;
    try {
      return await work();
    } finally {
      // A connection lost meanwhile has released the lock already; the work's own outcome stands.
      await unlockSession(reserved, lock).catch(() => undefined);
    }
  } finally {
    if (own) await own.end({ timeout: 5 }).catch(() => undefined);
    pooled?.release();
  }
}

/**
 * Storage that only reads, over something that runs queries and nothing else (the public projection's
 * reads, each inside a read-only transaction): it opens no transaction and takes no lock, and asking it to is
 * an error. Its write operations are there by type only: the database refuses each of them.
 */
export function createReadOnlyStorage(sql: SqlQueries): Storage {
  return {
    ...createTransactionStorage(sql),
    transaction: async () => {
      throw new Error("public storage is read-only");
    },
    transactionsAtOnce: 0,
    withAdvisoryLock: async (name) => {
      throw new Error(`advisory lock "${name}" cannot be taken on read-only storage`);
    },
  };
}

/**
 * Services nested in one publication transaction must never open independent commits, take an advisory lock
 * (it would be a session's and outlive the transaction) nor wait for the commit: code needing any of them fails at
 * once rather than running unguarded. A refusal fails the same way, as nothing can undo only what the nested service
 * wrote before it.
 */
export function bindStorageToTransaction(sql: SqlQueries): Storage {
  const queries = createTransactionStorage(sql, async () => {
    throw new Error("a step after commit cannot wait inside another's transaction");
  });
  return {
    ...queries,
    transaction: async (work) => {
      const result = await work(queries);
      if (isRefusal(result)) throw new Error(`refused inside a transaction: ${String(result.error)}`);
      return result;
    },
    transactionsAtOnce: 1,
    withAdvisoryLock: async (name) => {
      throw new Error(`advisory lock "${name}" cannot be taken inside a transaction`);
    },
  };
}

/** Carries a refused result out of `sql.begin`, which rolls back on any throw. */
class RolledBack extends Error {
  readonly result: unknown;
  constructor(result: unknown) {
    super("rolled back");
    this.result = result;
  }
}
const isRefusal = (value: unknown): value is { ok: false; error?: unknown } =>
  typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
