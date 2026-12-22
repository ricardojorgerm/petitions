// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public read schema, beside the live one: each projected table under its own name, as a view of the live
 * table's published columns, or for `groups` as a published copy. A public read resolves names through it first
 * (`searchPath`), so the ordinary storage queries read it as written.
 */
import type { SqlQueries } from "./connection.ts";

/** The setting the migrations read the public read schema's name from (set by migrate.ts). */
export const PUBLIC_SCHEMA_SETTING = "petitions.public_schema";

/** PostgreSQL's longest identifier, in bytes: a longer one would be cut short without an error. */
const IDENTIFIER_BYTES = 63;

/** The public read schema of a live schema: `public_read` beside `public`, `<schema>_public` beside any other. */
export function publicSchemaName(liveSchema: string): string {
  const name = liveSchema === "public" ? "public_read" : `${liveSchema}_public`;
  if (Buffer.byteLength(name) > IDENTIFIER_BYTES)
    throw new Error(`schema "${liveSchema}" has too long a name for its public read schema`);
  return name;
}

export const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The live schema and its public read schema, with the names a query gives their relations. */
export interface PublicSchema {
  live: string;
  public: string;
  /** `table` in the public schema as a public read finds it, schema-qualified and quoted. */
  read(table: string): string;
  /** `table` in the live schema, schema-qualified and quoted. */
  liveTable(table: string): string;
  /** The search path of a public read: the public schema, then the live one. */
  searchPath: string;
}

export function publicSchemaOf(liveSchema: string): PublicSchema {
  const name = publicSchemaName(liveSchema);
  const qualified = (schema: string, relation: string) => `${quoteIdentifier(schema)}.${quoteIdentifier(relation)}`;
  return {
    live: liveSchema,
    public: name,
    read: (table) => qualified(name, table),
    liveTable: (table) => qualified(liveSchema, table),
    searchPath: `${quoteIdentifier(name)}, ${quoteIdentifier(liveSchema)}`,
  };
}

/** The public read schema beside the schema `sql` reads by default. */
export async function publicSchema(sql: SqlQueries): Promise<PublicSchema> {
  const [row] = await sql<{ schema: string | null }[]>`select current_schema() as schema`;
  if (!row?.schema) throw new Error("the connection's search_path names no schema that exists");
  return publicSchemaOf(row.schema);
}
