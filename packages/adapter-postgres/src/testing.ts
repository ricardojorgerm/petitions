// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Test support: a fresh schema per test file on TEST_DATABASE_URL, migrated, dropped afterwards with the public
 * read schema its migrations made beside it. Never used in production code.
 */
import { randomUUID } from "node:crypto";
import type { Storage } from "@petitions/core";
import { connect, type Sql, type SqlQueries } from "./connection.ts";
import { migrate } from "./migrate.ts";
import { publicSchemaOf, quoteIdentifier } from "./public-schema.ts";
import { createPostgresStorage } from "./storage.ts";

export const TEST_DATABASE_URL =
  process.env["TEST_DATABASE_URL"] ?? "postgres://petitions:petitions@localhost:5432/petitions_test";

export interface TestDatabase {
  sql: Sql;
  storage: Storage;
  schema: string;
  /** `table` as a public read finds it, as a fragment of a query: `sql\`select … from ${published(t)}\``. */
  published(table: string): ReturnType<Sql["unsafe"]>;
  /** The signatures stored in main for a petition. */
  countSubmissions(petitionId: string): Promise<number>;
  drop(): Promise<void>;
}

/** Drops a schema the migrations ran in, and the public read schema they made beside it. */
export async function dropMigratedSchema(sql: SqlQueries, schema: string): Promise<void> {
  await sql.unsafe(`drop schema if exists ${quoteIdentifier(publicSchemaOf(schema).public)} cascade`);
  await sql.unsafe(`drop schema ${quoteIdentifier(schema)} cascade`);
}

/** A new schema name, `<prefix>_<creation time in base 36>_<random>`: the time lets a later run sweep what a killed one left. */
export const testSchemaName = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;

export async function createTestDatabase(): Promise<TestDatabase> {
  const schema = testSchemaName("t");
  const admin = connect(TEST_DATABASE_URL, { max: 1 });
  try {
    await admin.unsafe(`create schema ${schema}`);
  } finally {
    await admin.end();
  }
  const sql = connect(TEST_DATABASE_URL, { max: 8, schema });
  try {
    await migrate(sql);
  } catch (error) {
    try {
      await dropMigratedSchema(sql, schema);
    } finally {
      await sql.end();
    }
    throw error;
  }
  return {
    sql,
    storage: createPostgresStorage(sql),
    schema,
    published: (table) => sql.unsafe(publicSchemaOf(schema).read(table)),
    async countSubmissions(petitionId) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from submissions
        where petition_id = ${petitionId}`;
      return row!.count;
    },
    async drop() {
      try {
        await dropMigratedSchema(sql, schema);
      } finally {
        await sql.end();
      }
    },
  };
}
