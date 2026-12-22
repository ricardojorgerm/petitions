// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The `budgets` table: one row per budget, key and day, holding the units spent. */
import type { BudgetStore } from "@petitions/core";
import { bytes, purgeSome, type SqlQueries } from "./connection.ts";

export function budgetQueries(sql: SqlQueries): BudgetStore {
  return {
    async budgetSpent(budget, key, day, sinceDay = day) {
      const [row] = await sql<{ spent: number }[]>`select coalesce(sum(spent), 0)::int as spent from budgets
        where budget = ${budget} and key = ${key} and day between ${sinceDay} and ${day}`;
      return row!.spent;
    },
    async spendBudget(budget, key, day, maximum) {
      const cap = maximum ?? null;
      // The insert takes the day's first unit, which a maximum below one does not allow.
      const spent = await sql`insert into budgets (budget, key, day)
        select ${budget}, ${key}, ${day}::date where coalesce(${cap}::int, 1) > 0
        on conflict (budget, key, day) do update set spent = budgets.spent + 1
        where budgets.spent < coalesce(${cap}::int, budgets.spent + 1) returning 1`;
      return spent.length > 0;
    },
    async topBudgetSpender(budget, day) {
      const [row] = await sql<{ key: unknown; spent: number }[]>`select key, spent from budgets
        where budget = ${budget} and day = ${day} order by spent desc, key limit 1`;
      return row && { key: bytes(row.key), spent: row.spent };
    },
    async purgeBudgets(beforeDay) {
      await purgeSome(sql, "budgets", sql`day < ${beforeDay}`);
      await purgeSome(sql, "scratch_migration_places", sql`day < ${beforeDay}`);
    },
  };
}
