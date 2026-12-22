// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The scheduler's indexed selection of due petitions is `dueTransition`, said in SQL: neither more nor fewer. */
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  addDays,
  dueTransition,
  lifecyclePolicy,
  runLifecycleSchedule,
  today,
  type PetitionState,
} from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, removePetition } from "@petitions/test-helpers/integration/actors";

let h: TestHarness;
let petitionId: string;
let removedId: string;
beforeAll(async () => {
  h = await createHarness();
  const author = await registerMember(h);
  petitionId = (await publish(h, author)).petitionId;
  removedId = (await publish(h, author, { slug: "removida" })).petitionId;
  await removePetition(h, { petitionId: removedId }, author);
});
afterAll(() => h.close());

it("selects a petition exactly when an automatic transition is due on it", async () => {
  const day = today(h.context);
  const policy = lifecyclePolicy(h.context.config);
  const due = () =>
    h.context.storage.listDuePetitionIds(
      {
        today: day,
        closedThrough: addDays(day, -policy.autoArchiveAfterCloseDays),
        archivedThrough: addDays(day, -policy.purgeAfterArchiveDays),
      },
      10,
    );
  // Each date on, just before and just after its transition turns on (plus absent).
  const around = (days: number) => [null, ...[-1, 0, 1].map((offset) => addDays(day, offset - days))];
  const dueDate = (days: number) => addDays(day, -1 - days);
  const dueAmongBoth = async () => {
    const petitions = await Promise.all([petitionId, removedId].map((id) => h.context.storage.getPetition(id)));
    return petitions.filter((petition) => dueTransition(petition!, day, policy)).map((petition) => petition!.id);
  };
  // Vary each state's driving date across its boundary while keeping non-driving dates at past-due values so any
  // unintended SQL branch would false-positive; check both live and removed petitions.
  const cases: {
    state: PetitionState;
    closesOn: string;
    adhesionEndsOn: string | null;
    closedOn: string | null;
    archivedOn: string | null;
  }[] = [
    ...around(0)
      .slice(1)
      .map((closesOn) => ({
        state: "open" as const,
        closesOn: closesOn!,
        adhesionEndsOn: dueDate(0),
        closedOn: dueDate(policy.autoArchiveAfterCloseDays),
        archivedOn: dueDate(policy.purgeAfterArchiveDays),
      })),
    ...around(0).map((adhesionEndsOn) => ({
      state: "adhesion" as const,
      closesOn: dueDate(0),
      adhesionEndsOn,
      closedOn: dueDate(policy.autoArchiveAfterCloseDays),
      archivedOn: dueDate(policy.purgeAfterArchiveDays),
    })),
    ...around(policy.autoArchiveAfterCloseDays).map((closedOn) => ({
      state: "closed" as const,
      closesOn: dueDate(0),
      adhesionEndsOn: dueDate(0),
      closedOn,
      archivedOn: dueDate(policy.purgeAfterArchiveDays),
    })),
    ...around(policy.purgeAfterArchiveDays).map((archivedOn) => ({
      state: "archived" as const,
      closesOn: dueDate(0),
      adhesionEndsOn: dueDate(0),
      closedOn: dueDate(policy.autoArchiveAfterCloseDays),
      archivedOn,
    })),
    ...(["draft", "purged"] as const).map((state) => ({
      state,
      closesOn: dueDate(0),
      adhesionEndsOn: dueDate(0),
      closedOn: dueDate(policy.autoArchiveAfterCloseDays),
      archivedOn: dueDate(policy.purgeAfterArchiveDays),
    })),
  ];
  let selected = 0;
  for (const id of [petitionId, removedId])
    for (const row of cases) {
      await h.database.sql`update petitions set state = ${row.state}, closes_on = ${row.closesOn},
        adhesion_ends_on = ${row.adhesionEndsOn}, closed_on = ${row.closedOn}, archived_on = ${row.archivedOn}
        where id = ${id}`;
      const expected = await dueAmongBoth();
      expect((await due()).sort(), JSON.stringify({ id, ...row })).toEqual(expected.sort());
      selected += expected.length;
    }
  expect(selected).toBeGreaterThan(0);
});

it("applies the due transitions and leaves a petition that is not due alone", async () => {
  const day = today(h.context);
  await h.database.sql`update petitions set state = 'open', closes_on = ${day}, closed_on = null,
    adhesion_ends_on = null, archived_on = null where id = ${petitionId}`;
  expect(await runLifecycleSchedule(h.context)).toBe(0);
  h.clock.advanceDays(1);
  expect(await runLifecycleSchedule(h.context)).toBe(1);
  expect((await h.context.storage.getPetition(petitionId))!.state).toBe("closed");
});

it("lists at most the number asked for, the rest waiting for a later tick", async () => {
  const day = today(h.context);
  await h.database.sql`update petitions set state = 'open', closes_on = ${addDays(day, -1)}, closed_on = null,
    adhesion_ends_on = null, archived_on = null where id = ${petitionId}`;
  const due = (limit: number) =>
    h.context.storage.listDuePetitionIds({ today: day, closedThrough: day, archivedThrough: day }, limit);
  expect(await due(1)).toEqual([petitionId]);
  expect(await due(0)).toEqual([]);
});
