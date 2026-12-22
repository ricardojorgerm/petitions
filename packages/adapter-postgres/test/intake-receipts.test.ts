// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Receipts record their outcome and publication day, expire after the retry window and never allow a re-import. */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import {
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  withdraw,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { batchDigest } from "../src/scratch.ts";

it.skipIf(!hasScratchJournals)(
  "keeps receipts only for the retry window and treats a replay of a purged receipt as a no-op",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    try {
      const author = await registerMember(h);
      const alice = await registerMember(h);
      await registerMember(h);
      await openLog(h);
      const p = await publish(h, author, { slug: "receipt-retention" });
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const before = await h.database.countSubmissions(p.petitionId);
      const signed = await prepareSignature(h, alice, p, { fullName: "Synthetic Alice" });
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      const withdrawal = await withdraw(h, alice, p);
      expect(withdrawal.result.ok).toBe(true);
      h.clock.advanceMinutes(15);
      const originalBatches = await split.intake.seal(h.clock.now(), h.context.storage);
      const operations = originalBatches.flatMap((batch) => batch.operations);
      const signature = operations.find((op) => op.kind === "submission")!;
      const notice = operations.find((op) => op.kind === "withdrawal")!;
      expect(signature).toBeDefined();
      expect(notice).toBeDefined();
      await split.publish(h.context);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 1);

      // 1. Receipts carry their outcome and the site's day of the publication cutoff (UTC in this harness).
      const [state] = await main`select (cutoff at time zone 'UTC')::date::text as day from publication_state`;
      const receipts = await main`select id, outcome, day::text as day from intake_operations
        where id in (${signature.id}, ${notice.id}) order by id`;
      expect(receipts).toHaveLength(2);
      for (const receipt of receipts) expect(receipt).toMatchObject({ outcome: "published", day: state!.day });

      // 2. Receipts older than the retry window go; suppressed-admission receipts stay.
      const digest = "ab".repeat(32);
      await main`update intake_operations set day = (select (cutoff at time zone 'UTC')::date - 30
        from publication_state)`;
      await main`insert into intake_operations (id, digest, outcome, day) values
        ('withdrawal:old', ${digest}, 'published', (select (cutoff at time zone 'UTC')::date - 30 from publication_state)),
        ('admission:kept', ${digest}, 'suppressed', (select (cutoff at time zone 'UTC')::date - 30 from publication_state))`;
      await h.closeSlot();
      h.clock.advanceMinutes(15);
      await split.publish(h.context);
      const remaining = (await main`select id from intake_operations order by id`).map((row) => row.id);
      expect(remaining).not.toContain("withdrawal:old");
      expect(remaining).not.toContain(notice.id);
      expect(remaining).toContain("admission:kept");

      // 3. The same operations replayed in new batches are recognised from main's final state.
      const noticesBefore = (
        await main`select count(*)::int as n from withdrawal_notices where petition_id = ${p.petitionId}`
      )[0]!.n;
      expect(noticesBefore).toBe(1);
      const seal = split.intake.seal;
      const replay = originalBatches.map((batch) => ({ ...batch, id: randomUUID() }));
      split.intake.seal = async () => replay;
      await h.closeSlot();
      h.clock.advanceMinutes(15);
      await expect(split.publish(h.context)).resolves.toBeDefined();
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 1);
      expect(
        (await main`select count(*)::int as n from withdrawal_notices where petition_id = ${p.petitionId}`)[0]!.n,
      ).toBe(1);
      expect(await main`select 1 from intake_operations where id = ${notice.id}`).toEqual([]);

      // 4. An unrecognised stale withdrawal still fails closed.
      if (notice.kind !== "withdrawal") throw new Error("expected a withdrawal");
      const stale = [{ ...notice, id: `withdrawal:${randomUUID()}`, row: { ...notice.row, id: randomUUID() } }];
      const withdrawalBatch = originalBatches.find((batch) => batch.operations.includes(notice))!;
      split.intake.seal = async () => [
        {
          ...withdrawalBatch,
          id: randomUUID(),
          operations: stale,
          digest: batchDigest(stale),
        },
      ];
      await h.closeSlot();
      h.clock.advanceMinutes(15);
      await expect(split.publish(h.context)).rejects.toThrow(/late intake operation/);
      split.intake.seal = seal;
    } finally {
      await h.close();
    }
  },
);

it.skipIf(!hasScratchJournals)(
  "stamps receipts and keeps withdrawal places under the site's day, not UTC's",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    try {
      const author = await registerMember(h);
      const alice = await registerMember(h);
      await registerMember(h);
      await openLog(h);
      const p = await publish(h, author, { slug: "receipt-site-day" });
      // Just after midnight in Tokyo (UTC+9), while UTC is still on the 25th.
      h.changeSettings({ timeZone: "Asia/Tokyo" });
      h.clock.current = new Date("2026-10-25T15:01:00Z");
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const signed = await prepareSignature(h, alice, p, { fullName: "Synthetic Alice" });
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      expect((await withdraw(h, alice, p)).result.ok).toBe(true);
      h.clock.advanceMinutes(15);
      await split.publish(h.context);
      const receipts = await main`select distinct day::text as day from intake_operations where outcome is not null`;
      expect(receipts).toEqual([{ day: "2026-10-26" }]);
      // The notice's place is the current day's, so main keeps it for the rest of that day.
      expect(await main`select day::text as day from budgets where budget = 'withdrawal-place'`).toEqual([
        { day: "2026-10-26" },
      ]);
    } finally {
      await h.close();
    }
  },
);
