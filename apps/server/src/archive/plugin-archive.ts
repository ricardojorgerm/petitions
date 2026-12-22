// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A plugin's field list defines its archive format independently of database defaults. */
import { quoteIdentifier, type Sql, type SqlQueries } from "@petitions/adapter-postgres";
import { ArchiveRefused } from "./archive-files.ts";
import { validOwnerFields, type PluginArchive, type PluginRecordOwner } from "../plugins.ts";

interface RecordSource {
  table: string;
  /** Domain fields, using the same camel-case names as the plugin. */
  fields: readonly string[];
  order: readonly string[];
  json?: readonly string[];
  /** Fields among `fields` naming the record's core owner (`PluginRecordOwner`, `PluginArchive.owners`). */
  owners?: Readonly<Record<string, PluginRecordOwner>>;
}

const column = (field: string) => field.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());

/**
 * `transient` tables are emptied with the records' (`--replace`) but never archived. `schema` tables, such as
 * the module's migration ledger, belong to `migrate`: declared as the module's, never archived or emptied.
 */
export function pluginRecordArchive(
  migrate: (sql: Sql) => Promise<void>,
  sources: Readonly<Record<string, RecordSource>>,
  transient: readonly string[],
  schema: readonly string[] = [],
): PluginArchive {
  const kinds = Object.keys(sources);
  for (const [kind, { fields, owners = {} }] of Object.entries(sources)) {
    for (const field of Object.keys(owners))
      if (!fields.includes(field)) throw new Error(`plugin archive kind ${kind}: owner field ${field} is not archived`);
    if (!validOwnerFields(owners))
      throw new Error(`plugin archive kind ${kind}: a petitionChange owner needs exactly one petition owner beside it`);
  }
  const tables = [...Object.values(sources).map((source) => source.table), ...transient];
  const sourceFor = (kind: string) => {
    if (!Object.hasOwn(sources, kind)) throw new Error(`Unknown plugin archive kind: ${kind}`);
    return sources[kind]!;
  };
  // The host's refusal names the module; this says what is wrong with the record and what the operator can do.
  const wrongVersion = (kind: string, problem: string) =>
    new ArchiveRefused(
      `${kind} ${problem}. The archive was exported by another version of this module: configure the version that exported it, or leave the module out of SERVER_PLUGINS and import with --skip-missing-plugins, without its records`,
    );
  return {
    kinds,
    tables: [...tables, ...schema],
    emptied: tables,
    owners: Object.fromEntries(
      Object.entries(sources).flatMap(([kind, { owners }]) => (owners ? [[kind, owners]] : [])),
    ),
    migrate,
    async holdsData(sql) {
      // The target may be a bare database, before either host or plugin migrations.
      for (const table of tables) {
        const [relation] = await sql`select to_regclass(${table}) is not null as present`;
        if (relation?.present && (await sql`select 1 from ${sql(table)} limit 1`).length) return true;
      }
      return false;
    },
    async *read(sql, kind) {
      const { table, fields, order } = sourceFor(kind);
      // PostgreSQL instants can include microseconds. A JavaScript Date would round them to milliseconds.
      const columns = fields.map((field) => {
        const name = quoteIdentifier(column(field));
        return field.endsWith("At")
          ? `to_char(${name} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ${name}`
          : name;
      });
      const query = sql`select ${sql.unsafe(columns.join(", "))} from ${sql(table)} order by ${sql(order.map(column))}`;
      for await (const batch of query.cursor(500)) yield* batch;
    },
    async restore(sql: SqlQueries, kind, records) {
      const { table, fields, json } = sourceFor(kind);
      const columns = fields.map(column);
      const parameters = fields.map((field, index) => {
        const cast = json?.includes(field) ? "::text::jsonb" : field.endsWith("At") ? "::text::timestamptz" : "";
        return `$${index + 1}${cast}`;
      });
      const statement = `insert into ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(", ")}) values (${parameters.join(", ")})`;
      for await (const value of records) {
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          Object.keys(value).length !== fields.length ||
          fields.some((field) => !Object.hasOwn(value, field))
        )
          throw wrongVersion(kind, `record does not hold exactly the fields ${fields.join(", ")}`);
        const record = value as Record<string, unknown>;
        const values = fields.map((field) => {
          const v = record[field];
          if (json?.includes(field) && v !== null) return JSON.stringify(v);
          if (v === null || typeof v === "number" || typeof v === "boolean" || typeof v === "string") return v;
          throw wrongVersion(kind, `record's ${field} is not a plain value`);
        });
        await sql.unsafe(statement, values);
      }
    },
  };
}
