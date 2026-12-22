// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, logSlotAt } from "@petitions/core";
import { randomBytes, sha256, toHex, utf8 } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, sign, type Member, openLog } from "@petitions/test-helpers/integration/actors";

describe("the logs advance one slot at a time, sorted by hash within it", () => {
  let harness: TestHarness;
  let members: Member[];

  beforeAll(async () => {
    harness = await createHarness();
    members = [await registerMember(harness), await registerMember(harness), await registerMember(harness)];
    await openLog(harness);
  });
  afterAll(() => harness.close());

  it("queues entries with only their slot; the boundary appends them by hash, the author's signature first", async () => {
    const seqBefore = (await harness.context.storage.listTransparency(0, 10_000)).length;
    const petition = await publish(harness, members[0]!);
    for (const [index, name] of ["Ana Lopes", "Rui Costa"].entries())
      expect((await sign(harness, members[index + 1]!, petition, { fullName: name })).ok).toBe(true);

    // Only the publication is public yet: intentional authorship is logged at once, as with split storage.
    // Signatures wait for the slot to close. The queue holds no time of day.
    expect(await harness.context.storage.listSubmissionsLog(petition.petitionId, 0, 100)).toEqual([]);
    expect((await harness.context.storage.listTransparency(seqBefore, 100)).map((entry) => entry.kind)).toEqual([
      "publish",
    ]);
    const columns = await harness.database.sql<{ table: string; column: string; type: string }[]>`
      select table_name as table, column_name as column, data_type as type from information_schema.columns
      where table_schema = ${harness.database.schema} and table_name in ('transparency_queue', 'submissions_log_queue')`;
    expect(columns.filter((column) => column.type.startsWith("timestamp"))).toEqual([]);

    await harness.closeSlot();
    const entries = await harness.context.storage.listTransparency(seqBefore + 1, 100);
    const hashes = await Promise.all(entries.map(async (entry) => toHex(await sha256(utf8(entry.payload)))));
    expect(hashes).toEqual([...hashes].sort());
    const published = (
      JSON.parse((await harness.context.storage.listTransparency(seqBefore, 1))[0]!.payload) as {
        data: { authorCiphertextHash: string };
      }
    ).data;

    const log = await harness.context.storage.listSubmissionsLog(petition.petitionId, 0, 100);
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(toHex(log[0]!.ciphertextHash)).toBe(published.authorCiphertextHash);
    const others = log.slice(1).map((entry) => toHex(entry.ciphertextHash));
    expect(others).toEqual([...others].sort());
  });

  it("appends a record signed again once per signature, by day whatever order the queue holds them in", async () => {
    const petition = await publish(harness, members[0]!);
    await harness.closeSlot();
    const queued = { petitionId: petition.petitionId, ciphertextHash: randomBytes(32) };
    const slot = logSlotAt(harness.context, harness.context.clock.now());
    for (const day of [addDays(slot.day, 1), slot.day])
      await harness.context.storage.queueSubmissionsLog({ ...queued, ...slot, day });
    await harness.closeSlot();
    const log = await harness.context.storage.listSubmissionsLog(petition.petitionId, 1, 100);
    expect(log.map((entry) => entry.day)).toEqual([slot.day, addDays(slot.day, 1)]);
  });
});
