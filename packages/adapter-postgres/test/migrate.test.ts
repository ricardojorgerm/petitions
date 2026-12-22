// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Initial schema setup is idempotent and refuses an incompatible migration ledger; a session counts in UTC. */
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { connect } from "../src/connection.ts";
import { createTestDatabase, dropMigratedSchema, TEST_DATABASE_URL } from "../src/testing.ts";
import { migrate } from "../src/migrate.ts";

it("keeps a release database intact and refuses unknown migrations", async () => {
  const database = await createTestDatabase();
  try {
    expect(await migrate(database.sql)).toEqual([]);
    expect(await database.sql`select name from schema_migrations order by name`).toEqual(
      readdirSync(new URL("../migrations/", import.meta.url))
        .filter((name) => name.endsWith(".sql"))
        .sort()
        .map((name) => ({ name })),
    );
    await database.sql`insert into schema_migrations (name) values ('unknown_schema.sql')`;
    await expect(migrate(database.sql)).rejects.toThrow(/ledger does not match this release/);
    expect(await database.sql`select id from groups`).toEqual([{ id: "members" }]);
  } finally {
    await database.drop();
  }
});

it("puts the published copy of groups in public_read beside a database's public schema, under the live table's name", async () => {
  const name = `pr_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const admin = connect(TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`create database ${name}`);
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const sql = connect(url.href, { max: 1 });
  try {
    await migrate(sql);
    const [found] = await sql`select current_schema() as live, to_regclass('public_read.groups')::text as groups,
      to_regclass('public.published_groups')::text as old`;
    expect(found).toEqual({
      live: "public",
      groups: "public_read.groups",
      old: null,
    });
  } finally {
    await sql.end();
    await admin.unsafe(`drop database ${name}`).finally(() => admin.end());
  }
});

it("migrates into a public read schema an administrator made beforehand", async () => {
  const schema = `m_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const admin = connect(TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`create schema ${schema}`);
  await admin.unsafe(`create schema ${schema}_public`);
  const sql = connect(TEST_DATABASE_URL, { max: 1, schema });
  try {
    await migrate(sql);
    const [moved] = await admin<
      { found: boolean }[]
    >`select to_regclass(${`${schema}_public.groups`}) is not null as found`;
    expect(moved).toEqual({ found: true });
  } finally {
    await sql.end();
    await dropMigratedSchema(admin, schema);
    await admin.end();
  }
});

it("counts days in UTC whatever time zone the database was set up with, unless a setting says otherwise", async () => {
  const name = `tz_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const admin = connect(TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`create database ${name}`);
  await admin.unsafe(`alter database ${name} set timezone to 'Pacific/Kiritimati'`);
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const usual = connect(url.href, { max: 1 });
  const chosen = connect(url.href, { max: 1, settings: { TimeZone: "Europe/Lisbon" } });
  try {
    // 23:30 UTC is already the next day in Kiritimati, and in Lisbon's summer.
    const [session] = await usual`select current_setting('TimeZone') as zone,
      ('2026-07-15T23:30:00Z'::timestamptz)::date as day`;
    expect(session).toEqual({ zone: "UTC", day: "2026-07-15" });
    const [other] = await chosen`select ('2026-07-15T23:30:00Z'::timestamptz)::date as day`;
    expect(other).toEqual({ day: "2026-07-16" });
  } finally {
    await usual.end();
    await chosen.end();
    await admin.unsafe(`drop database ${name}`).finally(() => admin.end());
  }
});

it("takes back a keyring with more passkey wraps than today's passkey cap, as an older archive may hold", async () => {
  const database = await createTestDatabase();
  try {
    const wraps = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`credential-${index}`, "wrap"]));
    await database.sql`insert into accounts (id, created_day, user_handle) values ('many-passkeys', '2026-11-01', '\\x01')`;
    await database.sql`insert into keyrings (account_id, encrypted_keyring, passkey_wraps, recovery_wrap, recovery_public_key,
        write_public_key, updated_day)
      values ('many-passkeys', '\\x01', ${JSON.stringify(wraps)}::text::jsonb, 'wrap', ${randomBytes(32)},
        ${randomBytes(32)}, '2026-11-01')`;
    expect(await database.sql`select 1 from keyrings where account_id = 'many-passkeys'`).toHaveLength(1);
  } finally {
    await database.drop();
  }
});
