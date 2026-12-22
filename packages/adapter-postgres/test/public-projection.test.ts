// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public projection on its own: what one projection's read snapshot holds stays its own, a public read is
 * given only the columns the projection was told it may, and public storage only reads, inside a snapshot,
 * where it finds the public read schema under the live tables' names.
 */
import { randomUUID } from "node:crypto";
import { Busy, KEY_PURPOSES, type Storage } from "@petitions/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { connect } from "../src/connection.ts";
import { createPublicProjection } from "../src/public-projection.ts";
import { publicPetition, textMatches } from "../src/petition-explore.ts";
import { publicSchemaOf } from "../src/public-schema.ts";
import { createPostgresStorage } from "../src/storage.ts";
import { createTestDatabase, TEST_DATABASE_URL, type TestDatabase } from "../src/testing.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

it("keeps each projection's read snapshot to itself, so two in one process never read each other's", async () => {
  const first = await createPublicProjection(database.sql, database.sql);
  const second = await createPublicProjection(database.sql, database.sql);
  await database.sql`update publication_state set cutoff = '2026-01-01T00:00:00Z' where singleton`;
  const seen = await first.readSnapshot(async () => ({
    first: first.publicClock.now().toISOString(),
    second: second.publicClock.now().toISOString(),
  }));
  expect(seen).toEqual({ first: "2026-01-01T00:00:00.000Z", second: new Date(0).toISOString() });
});

it("bounds snapshot admission to a reader pool and gives up a disconnected reader's place", async () => {
  const reader = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const reads: Promise<unknown>[] = [];
  const track = <T>(read: Promise<T>) => {
    reads.push(read.catch(() => undefined));
    return read;
  };
  try {
    const first = await createPublicProjection(database.sql, reader);
    const second = await createPublicProjection(database.sql, reader);
    const begin = vi.spyOn(reader, "begin");
    const active = track(
      first.readSnapshot(async () => {
        markStarted();
        await held;
      }),
    );
    await started;

    const controller = new AbortController();
    const disconnected = vi.fn(async () => "disconnected");
    const queued = track(second.readSnapshot(disconnected, controller.signal));
    const refused = vi.fn(async () => "refused");
    const overflow = track(first.readSnapshot(refused));
    expect(begin).toHaveBeenCalledTimes(1);
    await expect(overflow).rejects.toBeInstanceOf(Busy);

    controller.abort();
    await expect(queued).rejects.toBeInstanceOf(Busy);
    const replacement = track(second.readSnapshot(async () => "replacement"));
    expect(begin).toHaveBeenCalledTimes(1);

    release();
    await active;
    await expect(replacement).resolves.toBe("replacement");
    expect(begin).toHaveBeenCalledTimes(2);
    expect(disconnected).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all(reads);
    await reader.end();
  }
});

it("refuses to publish a column it was not told about, rather than publish it by default", async () => {
  const fresh = await createTestDatabase();
  try {
    await fresh.sql`alter table groups add column operator_note text`;
    await fresh.sql`alter table ${fresh.published("groups")} add column operator_note text`;
    await expect(createPublicProjection(fresh.sql, fresh.sql)).rejects.toThrow(
      "groups.operator_note is neither published nor withheld",
    );
  } finally {
    await fresh.drop();
  }
});

it("gives a public read no withheld value, whatever a row holds", async () => {
  const canary = "Qwertycanary";
  const bytes = Buffer.from(canary);
  const petitionId = randomUUID();
  const { sql } = database;
  await sql`insert into accounts (id, created_day, user_handle) values ('canary', '2026-11-01', ${bytes})`;
  await sql`insert into petitions (id, slug, state, current_version_hash, author_account_id, petition_public_key,
      eligible_group, locale, title, summary, recipient, adhesion_days, published_on, closes_on, goals, privkey_wraps)
    values (${petitionId}, 'canary', 'open', '\\x01', 'canary', '\\x02', 'members', 'pt-PT', 'T', 'S', 'R', 30,
      '2026-11-01', '2026-12-01', '{"milestones":[]}', ${JSON.stringify([{ credentialId: canary, wrap: canary }])}::text::jsonb)`;
  await sql`insert into retrievals (petition_id, export_no, kind, submission_count, notice_count, author_assertion,
      resume_token_hash, resume_expires, day)
    values (${petitionId}, 1, 'full', 0, 0, '{}', ${bytes}, '2031-07-09T03:04:05Z', '2026-11-01')`;
  await sql`insert into ticket_keys (epoch_id, issue_from, issue_until, redeem_until, protocol)
    values ('canary', now(), now(), now(), '{}')`;
  await sql`insert into ticket_epoch_keys (epoch_id, purpose, public_key_spki, private_key_sealed)
    select 'canary', purpose, '\\x03', ${bytes} from unnest(${[...KEY_PURPOSES]}::text[]) purpose`;
  await sql`insert into groups (id, family, generation, opened_at, started_by, evidence)
    values ('g2', 'members', 2, '2026-11-01T00:00:00Z', ${canary}, ${canary})`;
  const projection = await createPublicProjection(sql, sql);
  await projection.refreshPublishedGroups(sql);
  const storage = projection.publicStorage;
  const read = await projection.readSnapshot(async () => [
    await storage.getPetition(petitionId),
    await storage.getPetitionBySlug("canary"),
    await storage.listRetrievals(petitionId),
    await storage.listTicketKeys(),
    await storage.listGroupGenerations("members"),
  ]);
  expect(read[0]).toMatchObject({ slug: "canary", privateKeyWraps: [] });
  // Every column a public read finds under each name, as text: bytes show as hex.
  const rows = await Promise.all(
    ["petitions", "retrievals", "ticket_epoch_keys", "groups"].map(
      (table) => sql`select t::text as row from ${database.published(table)} t`,
    ),
  );
  const seen = JSON.stringify([read, rows], (_key, value: unknown) =>
    value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value,
  );
  expect(seen).toContain(petitionId);
  for (const secret of [canary, bytes.toString("hex"), "2031-07-09"]) expect(seen).not.toContain(secret);
});

it("reads only inside a snapshot, where the database refuses any write", async () => {
  const projection = await createPublicProjection(database.sql, database.sql);
  const storage = projection.publicStorage;
  await expect(storage.listTicketKeys()).rejects.toThrow("only inside a read snapshot");
  expect(Array.isArray(await projection.readSnapshot(() => storage.listTicketKeys()))).toBe(true);
  await expect(
    projection.readSnapshot(() => storage.insertCommitment({ groupId: "members", commitment: "1" })),
  ).rejects.toThrow(/read-only transaction/);
});

it("reads a group's published copy inside a snapshot, under the live table's name, and not the live row", async () => {
  // One connection, so the live read and the public one below run the same statement on the same session.
  const one = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
  try {
    const projection = await createPublicProjection(one, one);
    await one`insert into groups (id, family, generation, opened_at, started_by, evidence, close_at_size)
      values ('g3', 'members', 3, '2026-11-01T00:00:00Z', 'administrator', 'signed', 100)`;
    await one.begin((tx) => projection.refreshPublishedGroups(tx));
    // Changed live after publication: a public read still sees what was published, and a live read the change.
    await one`update groups set close_at_size = 200 where id = 'g3'`;
    const closeAt = async (storage: Storage) =>
      (await storage.listGroupGenerations("members")).find((group) => group.groupId === "g3")?.closeAtSize;
    const live = createPostgresStorage(one);
    expect(await closeAt(live)).toBe(200);
    expect(await projection.readSnapshot(() => closeAt(projection.publicStorage))).toBe(100);
    expect(await closeAt(live)).toBe(200);
    // Outside the snapshot, the session finds the live tables again.
    expect((await one`select current_schema() as schema`)[0]).toEqual({ schema: database.schema });
  } finally {
    await one.end();
  }
});

it("reads through main's schemas even when the public reader's own default schema is another", async () => {
  // A dedicated read-only role may default to a schema of its own: here, `public`.
  const reader = connect(TEST_DATABASE_URL, { max: 1, schema: "public" });
  try {
    const projection = await createPublicProjection(database.sql, reader);
    const keys = await projection.readSnapshot(() => projection.publicStorage.listTicketKeys());
    expect(Array.isArray(keys)).toBe(true);
  } finally {
    await reader.end();
  }
});

it("serves public reads through a read-only role that was granted before the server first started", async () => {
  const fresh = await createTestDatabase();
  const role = `reader_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const url = new URL(TEST_DATABASE_URL);
  url.username = role;
  url.password = "reader";
  // The role's own default schema is another, and it is granted all it will ever be, before any view exists.
  const reader = connect(url.href, { max: 1, schema: "public" });
  const publicRead = `${fresh.schema}_public`;
  try {
    await fresh.sql.unsafe(`create role ${role} login password 'reader'`);
    await fresh.sql.unsafe(`grant usage on schema ${fresh.schema}, ${publicRead} to ${role}`);
    await fresh.sql.unsafe(`grant select on all tables in schema ${fresh.schema}, ${publicRead} to ${role}`);
    await fresh.sql.unsafe(`revoke select on ticket_keys from ${role}`);
    const projection = await createPublicProjection(fresh.sql, reader);
    // Ticket keys are read through their public view: the role holds nothing on the live table.
    expect(await projection.readSnapshot(() => projection.publicStorage.listTicketKeys())).toEqual([]);
    await expect(reader.unsafe(`select 1 from ${fresh.schema}.ticket_keys`)).rejects.toThrow(/permission denied/);
  } finally {
    await reader.end();
    await fresh.drop();
    await database.sql.unsafe(`drop role if exists ${role}`);
  }
});

it("gives a public read no withdrawal count, and none of a hidden petition's text until it is shown again", async () => {
  const petitionId = randomUUID();
  const { sql } = database;
  const text = "Hiddentextcanary";
  await sql`insert into accounts (id, created_day, user_handle) values ('hidden-author', '2026-11-01', '\\x01')`;
  await sql`insert into petitions (id, slug, state, current_version_hash, author_account_id, petition_public_key,
      eligible_group, locale, title, summary, recipient, adhesion_days, published_on, closes_on, goals, privkey_wraps,
      moderation_hidden)
    values (${petitionId}, 'hidden', 'open', '\\x01', 'hidden-author', '\\x02', 'members', 'pt-PT', ${text}, ${text},
      ${text}, 30, '2026-11-01', '2026-12-01', '{"milestones":[]}', '[]', true)`;
  await sql`insert into petition_versions (petition_id, version_hash, document, publish_evidence, day)
    values (${petitionId}, '\\x01', ${text}, '{}', '2026-11-01')`;
  await sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
    values (${petitionId}, 1, '2026-11-02', 'petition-update', ${text}, '{}')`;
  await sql`insert into retrievals (petition_id, export_no, kind, submission_count, notice_count, author_assertion, day)
    values (${petitionId}, 1, 'full', 3, 7, '{}', '2026-11-03')`;
  await createPublicProjection(sql, sql);
  const published = async () =>
    JSON.stringify(
      await Promise.all([
        sql`select t::text as row from ${database.published("petitions")} t where id = ${petitionId}`,
        ...["petition_versions", "petition_changes"].map(
          (table) => sql`select t::text as row from ${database.published(table)} t where petition_id = ${petitionId}`,
        ),
      ]),
    );
  expect(await published()).not.toContain(text);
  const [retrieval] = await sql`select submission_count, notice_count from ${database.published("retrievals")}
    where petition_id = ${petitionId}`;
  expect(retrieval).toEqual({ submissionCount: 3, noticeCount: null });
  await sql`update petitions set moderation_hidden = false where id = ${petitionId}`;
  expect((await published()).split(text).length - 1).toBe(5);
});

it("starts beside a public read in progress when no view needs changing", async () => {
  await createPublicProjection(database.sql, database.sql);
  const reader = connect(TEST_DATABASE_URL, { max: 1, schema: database.schema });
  const impatient = connect(TEST_DATABASE_URL, {
    max: 2,
    schema: database.schema,
    settings: { lock_timeout: "300ms" },
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    let reading!: () => void;
    const started = new Promise<void>((resolve) => (reading = resolve));
    const read = reader.begin(async (tx) => {
      await tx`select 1 from ${database.published("petitions")} limit 1`;
      reading();
      await held;
    });
    await started;
    await expect(createPublicProjection(impatient, impatient)).resolves.toBeDefined();
    release();
    await read;
  } finally {
    release();
    await Promise.all([reader.end(), impatient.end()]);
  }
});

it("answers an explore text search from an index through the public view, not by reading every petition", async () => {
  const { sql } = database;
  await createPublicProjection(sql, sql);
  const plan = await sql.begin(async (tx) => {
    await tx.unsafe(`set local search_path to ${publicSchemaOf(database.schema).searchPath}`);
    // A test table is small enough to read whole: only an index that can answer the match is chosen.
    await tx`set local enable_seqscan = off`;
    const lines = await tx`explain select count(*) from petitions p where ${publicPetition(tx)}
      and ${textMatches(tx, "árvores")}`;
    return lines.map((line) => Object.values(line)[0]).join("\n");
  });
  expect(plan).toMatch(/Index Cond: .*@@/);
});
