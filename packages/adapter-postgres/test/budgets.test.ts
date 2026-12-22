// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, expect, it } from "vitest";
import { SITE_WIDE } from "@petitions/core";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database?.drop());

const key = (byte: number) => new Uint8Array(32).fill(byte);

it("never passes a maximum when spends race, and spends without one freely", async () => {
  const day = "2026-11-03";
  const spends = await Promise.all(
    Array.from({ length: 12 }, () => database.storage.spendBudget("admission", SITE_WIDE, day, 5)),
  );
  expect(spends.filter(Boolean)).toHaveLength(5);
  expect(await database.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(5);
  expect(await database.storage.spendBudget("admission", SITE_WIDE, day)).toBe(true);
  expect(await database.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(6);
});

it("counts a window of days up to the day asked, and names the day's top spender", async () => {
  for (const [day, times] of [
    ["2026-11-04", 2],
    ["2026-11-06", 1],
    ["2026-11-07", 3],
  ] as const)
    for (let spent = 0; spent < times; spent++) await database.storage.spendBudget("email", key(2), day);
  await database.storage.spendBudget("email", key(3), "2026-11-06");
  expect(await database.storage.budgetSpent("email", key(2), "2026-11-06")).toBe(1);
  expect(await database.storage.budgetSpent("email", key(2), "2026-11-06", "2026-11-04")).toBe(3);
  expect(await database.storage.budgetSpent("email", key(2), "2026-11-07", "2026-11-05")).toBe(4);
  expect(await database.storage.topBudgetSpender("email", "2026-11-07")).toEqual({ key: key(2), spent: 3 });
  expect(await database.storage.topBudgetSpender("email", "2026-11-08")).toBeUndefined();
});

it("forgets the days before the one given, and the day's withdrawal places with what expires", async () => {
  await database.storage.spendBudget("withdrawal-place", key(4), "2026-11-09", 1);
  await database.storage.spendBudget("report-slot", key(4), "2026-11-09", 1);
  await database.storage.purgeExpired(new Date(), "2026-11-10");
  expect(await database.storage.budgetSpent("withdrawal-place", key(4), "2026-11-09")).toBe(0);
  expect(await database.storage.budgetSpent("report-slot", key(4), "2026-11-09")).toBe(1);
  await database.storage.purgeBudgets("2026-11-09");
  expect(await database.storage.budgetSpent("report-slot", key(4), "2026-11-09")).toBe(1);
  await database.storage.purgeBudgets("2026-11-10");
  expect(await database.sql`select 1 from budgets`).toHaveLength(0);
});

it("drains a backlog of expired rows over several purges, none removing more than a batch", async () => {
  await database.sql`insert into challenges (challenge_hash, purpose, expires_at)
    select sha256(i::text::bytea), 'login', now() - interval '1 day' from generate_series(1, 10001) as i`;
  const remaining = async () => (await database.sql`select count(*)::int as n from challenges`)[0]!["n"];
  await database.storage.purgeExpired(new Date(), "2026-11-10");
  expect(await remaining()).toBe(1);
  await database.storage.purgeExpired(new Date(), "2026-11-10");
  expect(await remaining()).toBe(0);
});
