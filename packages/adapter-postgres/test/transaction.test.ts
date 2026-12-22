// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { Busy, challengePurpose, err, ok, SITE_WIDE, StorageConflict } from "@petitions/core";
import { connect } from "../src/connection.ts";
import { createTestDatabase, TEST_DATABASE_URL, type TestDatabase } from "../src/testing.ts";
import { bindStorageToTransaction, createPostgresStorage, queriesOf } from "../src/storage.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database?.drop());
afterEach(() => vi.useRealTimers());

const challenge = (byte: number) => ({
  challengeHash: new Uint8Array(32).fill(byte),
  purpose: challengePurpose.login,
  expiresAt: new Date(Date.now() + 60_000),
});
const stored = async (byte: number) =>
  database.storage.consumeChallenge(new Uint8Array(32).fill(byte), challengePurpose.login, new Date());

it("rolls back what ran before a refusal, and commits what ran before a success", async () => {
  const refused = await database.storage.transaction(async (transaction) => {
    await transaction.insertChallenge(challenge(1), new Date(), 100);
    return err("refused" as const);
  });
  expect(refused).toEqual({ ok: false, error: "refused" });
  expect(await stored(1)).toBe(false);
  const accepted = await database.storage.transaction(async (transaction) => {
    await transaction.insertChallenge(challenge(2), new Date(), 100);
    return ok("done");
  });
  expect(accepted).toEqual({ ok: true, value: "done" });
  expect(await stored(2)).toBe(true);
  // Plain values are not results: they commit.
  await database.storage.transaction(async (transaction) => {
    await transaction.insertChallenge(challenge(3), new Date(), 100);
    return false;
  });
  expect(await stored(3)).toBe(true);
});

it("commits nothing of a publication when a service nested in it refuses after writing", async () => {
  const publication = database.sql.begin(async (transaction) => {
    const nested = bindStorageToTransaction(transaction);
    await nested.insertChallenge(challenge(4), new Date(), 100);
    await nested.transaction(async (inner) => {
      await inner.insertChallenge(challenge(5), new Date(), 100);
      return err("refused" as const);
    });
    // Reached only if the refusal passed for an answer: what it wrote would commit with the rest.
  });
  await expect(publication).rejects.toThrow(/refused inside a transaction/);
  expect(await stored(4)).toBe(false);
  expect(await stored(5)).toBe(false);
  // A success, or a plain value, joins the publication as before.
  await database.sql.begin(async (transaction) => {
    const nested = bindStorageToTransaction(transaction);
    expect(await nested.transaction(async () => ok("done"))).toEqual({ ok: true, value: "done" });
    expect(await nested.transaction(async (inner) => inner.insertChallenge(challenge(6), new Date(), 100))).toBe(true);
  });
  expect(await stored(6)).toBe(true);
});

it("takes no place on a day whose maximum is zero or less", async () => {
  const day = "2026-11-21";
  for (const maximum of [0, -1]) {
    expect(await database.storage.spendBudget("admission", SITE_WIDE, day, maximum)).toBe(false);
    expect(await database.storage.spendBudget("guest-email", SITE_WIDE, day, maximum)).toBe(false);
  }
  expect(await database.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(0);
  expect(await database.storage.budgetSpent("guest-email", SITE_WIDE, day)).toBe(0);
  expect(await database.storage.spendBudget("admission", SITE_WIDE, day, 1)).toBe(true);
  expect(await database.storage.spendBudget("admission", SITE_WIDE, day, 1)).toBe(false);
});

it("refuses an advisory lock inside a transaction instead of running the work unguarded", async () => {
  let ran = false;
  await expect(
    bindStorageToTransaction(database.sql).withAdvisoryLock("scheduler", async () => {
      ran = true;
    }),
  ).rejects.toThrow(/cannot be taken inside a transaction/);
  expect(ran).toBe(false);
});

it("names the unique key a conflicting write met, and lets any other unique violation through as itself", async () => {
  const userHandle = new Uint8Array(32).fill(9);
  await database.storage.insertAccount({ id: "account-a", userHandle, createdDay: "2026-12-01" });
  const second = database.storage.transaction((transaction) =>
    transaction.insertAccount({ id: "account-b", userHandle, createdDay: "2026-12-01" }),
  );
  await expect(second).rejects.toMatchObject({ name: "Error", key: "account" });
  await expect(second).rejects.toBeInstanceOf(StorageConflict);
  // A unique key no service answers is a failure, not a conflict one of them would answer as its own refusal.
  await database.storage.insertChallenge(challenge(4), new Date(), 100);
  const repeated = database.storage.transaction((transaction) =>
    transaction.insertChallenge(challenge(4), new Date(), 100),
  );
  await expect(repeated).rejects.not.toBeInstanceOf(StorageConflict);
  await expect(repeated).rejects.toMatchObject({ code: "23505" });
});

it("answers busy when a lock another transaction holds does not come free within the lock timeout", async () => {
  let release!: () => void;
  let locked!: () => void;
  const held = new Promise<void>((resolve) => (locked = resolve));
  const publication = database.sql.begin(async (transaction) => {
    await bindStorageToTransaction(transaction).lockAnonymousIntake();
    locked();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await held;
  try {
    const waiting = database.storage.transaction(async (transaction) => {
      // A request's ten seconds, shortened.
      await queriesOf(transaction)`select set_config('lock_timeout', '100ms', true)`;
      await transaction.lockAnonymousIntakeShared();
    });
    await expect(waiting).rejects.toBeInstanceOf(Busy);
  } finally {
    release();
    await publication;
  }
});

it("refuses a transaction that waited ten seconds for a connection, and never runs it", async () => {
  const pool = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
  const storage = createPostgresStorage(pool);
  try {
    let end!: () => void;
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    // The pool's one connection is in use until `end`.
    const first = storage.transaction(async (transaction) => {
      await transaction.insertChallenge(challenge(30), new Date(), 100);
      holding();
      await new Promise<void>((resolve) => (end = resolve));
      return "first";
    });
    await held;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const work = vi.fn(async () => "late");
    const waiting = storage.transaction(work);
    const refused = expect(waiting).rejects.toBeInstanceOf(Busy);
    await vi.advanceTimersByTimeAsync(10_000);
    await refused;
    vi.useRealTimers();
    end();
    await expect(first).resolves.toBe("first");
    // The connection is free again: the refused work did not run on it, and a new transaction does.
    await expect(storage.transaction(async () => "next")).resolves.toBe("next");
    expect(work).not.toHaveBeenCalled();
    expect(await stored(30)).toBe(true);
  } finally {
    await pool.end({ timeout: 5 });
  }
});

it("refuses excess transactions while allowing one caller to wait per connection", async () => {
  const pool = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
  const storage = createPostgresStorage(pool);
  let holding!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (holding = resolve));
  const first = storage.transaction(async () => {
    holding();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await held;
  const queued = storage.transaction(async () => "queued");
  const excess = storage.transaction(async () => "entered").catch((error: unknown) => error);
  try {
    expect(await Promise.race([excess, sleep(100, "waiting")])).toBeInstanceOf(Busy);
  } finally {
    release();
    await Promise.all([first, queued, excess]);
    await pool.end({ timeout: 5 });
  }
  await expect(queued).resolves.toBe("queued");
});
