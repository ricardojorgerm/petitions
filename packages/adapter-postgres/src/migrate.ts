// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Forward-only SQL migrations from ../migrations, applied in order inside
 * one serialized transaction, recorded in schema_migrations, in the schema the connection reads by default.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unbounded, type Sql } from "./connection.ts";
import { PUBLIC_SCHEMA_SETTING, publicSchema } from "./public-schema.ts";
import { lock } from "./locks.ts";

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL("../migrations/", import.meta.url));

/** This release's migrations by name, in the order they apply: what a database it migrates records. */
export function releaseMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIRECTORY)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/**
 * Applies the release's pending migrations in one transaction under a lock and returns their names (none when up to
 * date). Throws when the database records a migration this release does not have.
 */
export async function migrate(sql: Sql): Promise<string[]> {
  return (await sql.begin(async (transaction) => {
    await unbounded(transaction);
    await lock(transaction, "schema-migrations");
    await transaction`create table if not exists schema_migrations (name text primary key)`;
    const applied = new Set(
      (await transaction<{ name: string }[]>`select name from schema_migrations`).map((row) => row.name),
    );
    const available = releaseMigrations();
    const unknown = [...applied].filter((name) => !available.includes(name));
    if (unknown.length)
      throw new Error("database migration ledger does not match this release; use an empty release database");
    const pending = available.filter((name) => !applied.has(name));
    // A migration that makes or changes the public read schema finds its name here.
    const { public: publicSchemaName } = await publicSchema(transaction);
    await transaction`select set_config(${PUBLIC_SCHEMA_SETTING}, ${publicSchemaName}, true)`;
    for (const name of pending) {
      await transaction.unsafe(readFileSync(MIGRATIONS_DIRECTORY + name, "utf8"));
      await transaction`insert into schema_migrations (name) values (${name})`;
    }
    return pending;
  })) as string[];
}
