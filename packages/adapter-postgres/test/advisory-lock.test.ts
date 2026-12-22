// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A session advisory lock (the scheduler's, the scratch handoff's) is held on a connection of its own, so the
 * locked work still has the whole pool: with a pool of one connection it runs instead of waiting on itself.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { connect, type Sql } from "../src/connection.ts";
import { createPostgresStorage } from "../src/storage.ts";
import { createTestDatabase, TEST_DATABASE_URL, type TestDatabase } from "../src/testing.ts";

let database: TestDatabase;
let single: Sql;
beforeAll(async () => {
  database = await createTestDatabase();
  single = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
});
afterAll(async () => {
  await single?.end();
  await database?.drop();
});

const within = <T>(work: Promise<T>, milliseconds: number) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the locked work waited")), milliseconds)),
  ]);

it("runs the locked work on a pool of one connection, and still keeps a second holder out", async () => {
  const storage = createPostgresStorage(single);
  const result = await within(
    storage.withAdvisoryLock("lock-test", async () => {
      const [row] = await single<{ answer: number }[]>`select 1 as answer`;
      // Held meanwhile: another holder of the same lock is refused, not made to wait.
      const second = await database.storage.withAdvisoryLock("lock-test", async () => "second");
      return { answer: row!.answer, second };
    }),
    5_000,
  );
  expect(result).toEqual({ answer: 1, second: undefined });
  // Released afterwards.
  expect(await database.storage.withAdvisoryLock("lock-test", async () => "again")).toBe("again");
});

it("frees the lock when its holder's connection is lost, so a later holder is not kept out for good", async () => {
  let started!: () => void, finish!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const held = new Promise<void>((resolve) => (finish = resolve));
  const first = createPostgresStorage(single).withAdvisoryLock("scheduler", async () => {
    started();
    await held;
    return "first";
  });
  await running;
  const second = () => database.storage.withAdvisoryLock("scheduler", async () => "second");
  expect(await second()).toBeUndefined();
  // The server ends the holder's session, as a failover or a network cut would.
  await single`
    select pg_terminate_backend(pid) from pg_locks
    where locktype = 'advisory' and granted
      and (classid::bigint << 32 | objid::bigint) = hashtextextended(current_schema() || ':scheduler', 0)`;
  await expect.poll(second).toBe("second");
  // The first holder's work is not interrupted: its own outcome stands.
  finish();
  expect(await first).toBe("first");
});
