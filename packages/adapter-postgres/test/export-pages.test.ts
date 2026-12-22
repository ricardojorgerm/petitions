// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** An export reads its records a page at a time, in the order of each record's first log entry. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

it("gives every submission of an export once, page by page, in log order, and none of a later export", async () => {
  const { sql, storage } = database;
  const petitionId = randomUUID();
  await sql`insert into accounts (id, created_day, user_handle) values ('exporter', '2026-11-01', '\\x01')`;
  await sql`insert into petitions (id, slug, state, current_version_hash, author_account_id, petition_public_key,
      eligible_group, locale, title, summary, recipient, adhesion_days, published_on, closes_on, goals, privkey_wraps)
    values (${petitionId}, 'exported', 'closed', '\\x01', 'exporter', '\\x02', 'members', 'pt-PT', 'T', 'S', 'R', 30,
      '2026-11-01', '2026-12-01', '{"milestones":[]}', '[]')`;
  // 1,300 records: the log holds them in the reverse of their numbers; 1,151 to 1,200 come twice (the same record
  // submitted again, logged once); 1,201 on are in the next export.
  await sql`insert into submissions (id, petition_id, version_hash, ciphertext, sealed_statement, submission_hash,
      export_no, received_day)
    select gen_random_uuid(), ${petitionId}, '\\x01', int4send(n), '\\x02', int4send(n), case when n > 1200 then 2 else 1 end,
      '2026-11-02'
    from generate_series(1, 1300) n, generate_series(1, case when n between 1151 and 1200 then 2 else 1 end)`;
  await sql`insert into submissions_log (petition_id, seq, ciphertext_hash, entry_hash, day)
    select ${petitionId}, 1301 - n, sha256(int4send(n)), '\\x03', '2026-11-02' from generate_series(1, 1300) n`;
  const pages = [await storage.exportSubmissionsPage(petitionId, 1)];
  while (pages.at(-1)!.next) pages.push(await storage.exportSubmissionsPage(petitionId, 1, pages.at(-1)!.next));
  expect(pages.length).toBeGreaterThan(1);
  const records = pages.flatMap((page) => page.rows).map((row) => Buffer.from(row.ciphertext).readInt32BE());
  const expected = Array.from({ length: 1200 }, (_, index) => 1200 - index).flatMap((n) => (n > 1150 ? [n, n] : [n]));
  expect(records).toEqual(expected);
});
