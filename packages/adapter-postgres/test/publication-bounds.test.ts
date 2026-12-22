// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The bounds of a request pool on main: a migration and a publication may wait and run past them; a request may
 * not. And a publication's housekeeping runs after it lets intake go on.
 */
import { expect, it } from "vitest";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { openLog } from "@petitions/test-helpers/integration/actors";
import { connect, REQUEST_BOUNDS, type Sql } from "../src/connection.ts";
import { lock, lockShared } from "../src/locks.ts";
import { migrate } from "../src/migrate.ts";
import { createTestDatabase, TEST_DATABASE_URL } from "../src/testing.ts";

/** A request pool on `schema`, with the bounds of the server's own but a short wait for a lock. */
const requestPool = (schema: string) =>
  connect(TEST_DATABASE_URL, { max: 4, schema, settings: { ...REQUEST_BOUNDS, lock_timeout: "200ms" } });

/** Holds `take` in a transaction of `sql`'s until the returned release is called. */
async function hold(sql: Sql, take: (tx: Sql) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let taken!: () => void;
  const ready = new Promise<void>((resolve) => (taken = resolve));
  const done = sql.begin(async (tx) => {
    await take(tx as unknown as Sql);
    taken();
    await released;
  });
  await ready;
  return async () => {
    release();
    await done;
  };
}

it("gives up a request's lock wait at the bound, while a migration waits its turn", async () => {
  const database = await createTestDatabase();
  const bounded = requestPool(database.schema);
  try {
    const release = await hold(database.sql, (tx) => lock(tx, "schema-migrations"));
    await expect(bounded.begin((tx) => lock(tx, "schema-migrations"))).rejects.toThrow(/lock timeout/);
    const migrated = migrate(bounded);
    setTimeout(() => void release(), 500);
    await expect(migrated).resolves.toEqual([]);
  } finally {
    await bounded.end();
    await database.drop();
  }
});

it.skipIf(!hasScratchJournals)(
  "publishes past a request's bound, and lets intake go on while it tidies up afterwards",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    const bounded = requestPool(h.database.schema);
    try {
      await openLog(h);
      const split = await splitPublication({ main: bounded, context: h.context });
      await split.publish(h.context);

      // Intake holds the shared lock longer than a request may wait: the publication waits for it.
      h.clock.advanceMinutes(15);
      const intake = await hold(main, (tx) => lockShared(tx, "anonymous-intake"));
      const waited = split.publish(h.context);
      setTimeout(() => void intake(), 500);
      await expect(waited).resolves.toBeDefined();

      // Its housekeeping is held up: intake takes its lock meanwhile, the publication having committed.
      h.clock.advanceMinutes(15);
      const tidying = await hold(main, (tx) => tx`lock table intake_operations in exclusive mode`);
      const published = split.publish(h.context);
      for (
        let tries = 0;
        !(await main`select 1 from pg_locks where not granted and relation = 'intake_operations'::regclass`).length;
        tries++
      ) {
        if (tries > 100) throw new Error("the publication never reached its housekeeping");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await expect(bounded.begin((tx) => lockShared(tx, "anonymous-intake"))).resolves.toBeDefined();
      await tidying();
      await expect(published).resolves.toBeDefined();
    } finally {
      await bounded.end();
      await h.close();
    }
  },
);

it.skipIf(!hasScratchJournals)("gives up a stuck intake lock and can publish once intake releases it", async () => {
  const h = await createHarness();
  try {
    await openLog(h);
    const split = await splitPublication({ main: h.database.sql, context: h.context });
    await split.publish(h.context);
    const previous = split.publicClock.now();
    h.clock.advanceMinutes(15);

    const release = await hold(h.database.sql, (tx) => lockShared(tx, "anonymous-intake"));
    // Let an unbounded implementation finish and fail the assertion without leaving the test databases locked.
    const stopHolding = setTimeout(() => void release(), 20_000);
    try {
      await expect(split.publish(h.context)).rejects.toMatchObject({ code: "55P03" });
      await expect(split.readSnapshot(async () => split.publicClock.now())).resolves.toEqual(previous);
    } finally {
      clearTimeout(stopHolding);
      await release();
    }

    await split.publish(h.context);
    expect(split.publicClock.now().getTime()).toBeGreaterThan(previous.getTime());
  } finally {
    await h.close();
  }
});
