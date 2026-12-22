// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Publication checks its own work before main commits it. Each case here spoils one part of that work from
 * inside the publication's transaction (a trigger on main), and the publication refuses to commit: main is
 * left as it was, scratch keeps the batch, and the next publication, unspoiled, publishes it.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { hasScratchJournals, leaseScratchJournal } from "@petitions/test-helpers/integration/scratch";
import type { Sql } from "../src/connection.ts";
import { createSplitPublication, type SplitPublication } from "../src/publication.ts";

let h: TestHarness;
let main: Sql;
let journal: Awaited<ReturnType<typeof leaseScratchJournal>>;
let split: SplitPublication;
let members: Member[];
let petition: PublishedPetition;

beforeAll(async () => {
  if (!hasScratchJournals) return;
  h = await createHarness();
  main = h.database.sql;
  members = [];
  for (let index = 0; index < 4; index++) members.push(await registerMember(h));
  await openLog(h);
  petition = await publish(h, members[0]!, { slug: "publication-check" });
  await h.closeSlot();
  journal = await leaseScratchJournal();
  split = await createSplitPublication({ main, context: h.context, journal: journal.url });
  await split.publish(h.context);
  h.context.intake = split.intake;
}, 60_000);
afterAll(async () => {
  if (!hasScratchJournals) return;
  await split.node.close();
  await journal.release();
  await h.close();
});

/** What a publication changes in main, as one comparable value. */
const mainState = async () => ({
  marker: await main`select * from publication_state`,
  submissions: await main`select count(*)::int from submissions`,
  logged: await main`select count(*)::int from submissions_log`,
  transparency: await main`select count(*)::int from transparency_log`,
  roots: await main`select group_id, batch_no, size, logged from group_roots order by 1, 2`,
  leaves: await main`select count(*)::int from identity_commitments where batch_no is not null`,
  receipts: await main`select count(*)::int from intake_operations`,
});

it.skipIf(!hasScratchJournals).each([
  {
    spoiled: "a submission missing from its log",
    trigger: "before insert on submissions_log for each row",
    body: "return null;",
    refusal: /was owed 1 log entries and got 0/,
  },
  {
    spoiled: "a log entry no submission is owed",
    trigger: "after insert on submissions_log for each statement",
    body: `insert into submissions_log (petition_id, seq, ciphertext_hash, entry_hash, day)
      select petition_id, max(seq) + 1, '\\x00', '\\x00', max(day) from submissions_log group by petition_id;
      return null;`,
    // The statement trigger's own insert fires it again, once.
    guard: "when (pg_trigger_depth() = 0)",
    refusal: /was owed 1 log entries and got 2/,
  },
  {
    spoiled: "a closed slot's queue left with entries",
    trigger: "before delete on transparency_queue for each row",
    body: "return null;",
    refusal: /a closed slot's queue was not emptied/,
  },
  {
    spoiled: "a group change that skips a number",
    trigger: "before insert on group_roots for each row",
    body: "new.batch_no := new.batch_no + 1; return new;",
    refusal: /group members does not continue from its change \d+/,
  },
  {
    spoiled: "a group root sized for more than its leaves",
    trigger: "before insert on group_roots for each row",
    body: "new.size := new.size + 1; return new;",
    refusal: /group members grew by other than its new leaves/,
  },
  {
    spoiled: "a closed slot's group change left unlogged",
    trigger: "before update on group_roots for each row",
    body: "return null;",
    refusal: /group members has a closed slot's change that was not logged/,
  },
  {
    spoiled: "a public clock set back",
    trigger: "before update on publication_state for each row",
    body: "new.cutoff := old.cutoff - interval '1 hour'; new.intake_replay_floor := new.cutoff; return new;",
    refusal: /the public clock would read/,
  },
])("refuses to commit $spoiled", async ({ trigger, body, guard = "", refusal }) => {
  // A signature and a new member for the closed slot: every part of the publication has work to do.
  const signer = members.pop()!;
  const signed = await prepareSignature(h, signer, petition, { fullName: "Signs before the spoiled publication" });
  expect((await submitBody(h, signed.body)).ok).toBe(true);
  members.unshift(await registerMember(h));
  h.clock.advanceMinutes(h.context.settings().slotMinutes);
  const before = await mainState();
  const clock = split.publicClock.now();

  await main.unsafe(`create function spoil() returns trigger language plpgsql as $$ begin ${body} end $$;
    create trigger spoil ${trigger} ${guard} execute function spoil()`);
  try {
    const refused = await split.publish(h.context).catch((error: unknown) => error);
    // The scheduler's log line names a failed tick by its error's name, and prints nothing else of it.
    expect((refused as Error).name).toBe("PublicationCheckFailed");
    expect((refused as Error).message).toMatch(refusal);
  } finally {
    await main.unsafe(`drop function spoil() cascade`);
  }
  expect(await mainState()).toEqual(before);
  expect(split.publicClock.now()).toEqual(clock);

  // Scratch kept what the refused publication did not commit.
  await split.publish(h.context);
  const after = await mainState();
  expect(after.submissions[0]!["count"]).toBe((before.submissions[0]!["count"] as number) + 1);
  expect(after.logged[0]!["count"]).toBe((before.logged[0]!["count"] as number) + 1);
  expect(after.leaves[0]!["count"]).toBe((before.leaves[0]!["count"] as number) + 1);
  expect(split.publicClock.now().getTime()).toBeGreaterThan(clock.getTime());
});
