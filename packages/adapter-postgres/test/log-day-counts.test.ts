// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The per-day counts of a petition's log are the log's own, kept as it grows: what a recount of it gives. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { addDays, today } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, sign, type Member, openLog } from "@petitions/test-helpers/integration/actors";

let h: TestHarness;
let members: Member[];
beforeAll(async () => {
  h = await createHarness();
  members = [];
  for (let index = 0; index < 3; index++) members.push(await registerMember(h));
  await openLog(h);
});
afterAll(() => h.close());

it("counts each day's entries as the closed slots are logged, over several days and petitions", async () => {
  const first = await publish(h, members[0]!, { slug: "day-counts-one" });
  const second = await publish(h, members[1]!, { slug: "day-counts-two" });
  await sign(h, members[1]!, first, { fullName: "Signer 1" });
  await sign(h, members[2]!, first, { fullName: "Signer 2" });
  await h.closeSlot();
  h.clock.advanceDays(1);
  await sign(h, members[0]!, second, { fullName: "Signer 3" });
  await sign(h, members[2]!, second, { fullName: "Signer 4" });
  // Still queued: its slot is open, so neither the log nor the counts show it.
  const day = today(h.context);
  expect(await h.context.storage.submissionActivity(second.petitionId, addDays(day, -29), day)).toEqual([
    { day: addDays(day, -1), count: 1 },
  ]);
  await h.closeSlot();
  expect(await h.context.storage.submissionActivity(second.petitionId, addDays(day, -29), day)).toEqual([
    { day, count: 2 },
    { day: addDays(day, -1), count: 1 },
  ]);
  expect(await h.context.storage.submissionActivity(first.petitionId, addDays(day, -29), day)).toEqual([
    { day: addDays(day, -1), count: 3 },
  ]);
  const counted = await h.database.sql`select petition_id, day, count from submissions_log_days order by 1, 2`;
  expect(counted).toEqual(
    await h.database.sql`select petition_id, day, count(*)::int as count from submissions_log group by 1, 2
      order by 1, 2`,
  );
});
