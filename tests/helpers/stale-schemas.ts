// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Vitest global setup: drops the schemas a killed test run left on the test databases. Test schemas are named
 * `<prefix>_<creation time>_<random>` (testSchemaName); only those older than a few hours are dropped, so a run
 * in progress, here or by another person on a shared database, is never touched.
 */
import { connect } from "@petitions/adapter-postgres";
import { dropMigratedSchema, TEST_DATABASE_URL } from "@petitions/adapter-postgres/testing";

const STALE_AFTER_MILLISECONDS = 3 * 3_600_000;
const NAME = /^(?:t|w)_([0-9a-z]+)_[0-9a-f]{16}$/;

export default async function sweepStaleSchemas(): Promise<void> {
  const now = Date.now();
  const sql = connect(TEST_DATABASE_URL, { max: 1 });
  try {
    const schemas = await sql<{ name: string }[]>`select nspname as name from pg_namespace where nspname ~ '^(t|w)_'`;
    for (const { name } of schemas) {
      const created = NAME.exec(name)?.[1];
      if (created === undefined || now - parseInt(created, 36) < STALE_AFTER_MILLISECONDS) continue;
      await dropMigratedSchema(sql, name);
    }
  } catch (error) {
    console.warn(`stale test schemas not swept on a test database: ${error instanceof Error ? error.name : "error"}`);
  } finally {
    await sql.end();
  }
}
