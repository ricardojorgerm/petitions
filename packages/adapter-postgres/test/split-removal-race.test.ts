// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import { randomInt } from "node:crypto";
import {
  registerMember,
  publish,
  prepareSignature,
  removePetition,
  submitBody,
  withdraw,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // Keep failure bounded even if the synchronization point regresses.
  throw new Error("expected database lock wait did not occur");
}

const cases = [
  { kind: "submission", winner: "removal" },
  { kind: "withdrawal", winner: "removal" },
  { kind: "submission", winner: "import" },
  { kind: "withdrawal", winner: "import" },
] as const;

it.skipIf(!hasScratchJournals).each(cases)(
  "$kind payload stays erased when $winner acquires the petition first",
  async ({ kind, winner }) => {
    const h = await createHarness();
    let unlock: (() => Promise<void>) | undefined;
    let racing: Promise<unknown>[] = [];
    try {
      const author = await registerMember(h),
        alice = await registerMember(h);
      await registerMember(h);
      await openLog(h);
      const petition = await publish(h, author);
      await h.closeSlot();
      const sql = h.database.sql;
      const split = await splitPublication({ main: sql, context: h.context });
      await split.publish(h.context);
      h.context.intake = split.intake;
      if (kind === "submission") {
        const signed = await prepareSignature(h, alice, petition, { fullName: "Synthetic Alice" });
        expect((await submitBody(h, signed.body)).ok).toBe(true);
      } else expect((await withdraw(h, alice, petition)).result.ok).toBe(true);
      h.clock.advanceMinutes(15);
      const blockedBy = async (pid: number) => {
        const [row] =
          await sql`select exists(select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))) as blocked`;
        return row!.blocked === true;
      };
      const remove = async () => {
        expect((await removePetition(h, petition, author)).ok).toBe(true);
      };
      const publishAgain = () => split.publish(h.context);
      // The winner is paused at its first insert, after it locked the petition and before it erases or publishes.
      const imported = kind === "submission" ? "submissions" : "withdrawal_notices";
      const [pausedAt, winning, losing] =
        winner === "removal"
          ? (["removals", remove, publishAgain] as const)
          : ([imported, publishAgain, remove] as const);
      const lockId = randomInt(900_000, 1_900_000);
      const control = await sql.reserve();
      await control`select pg_advisory_lock(${lockId})`;
      unlock = async () => {
        await control`select pg_advisory_unlock(${lockId})`;
        control.release();
      };
      await sql.unsafe(
        `create function pause_winner() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(${lockId}); return new; end $$; create trigger pause_winner before insert on ${pausedAt} for each row execute function pause_winner()`,
      );
      const won = winning();
      void won.catch(() => undefined);
      let winnerPid = 0;
      await waitFor(async () => {
        const [waiter] =
          await sql`select pid from pg_locks where locktype='advisory' and objid=${lockId}::oid and not granted`;
        winnerPid = Number(waiter?.pid ?? 0);
        return winnerPid > 0;
      });
      const lost = losing();
      void lost.catch(() => undefined);
      racing = [won, lost];
      await waitFor(() => blockedBy(winnerPid));
      await unlock();
      unlock = undefined;
      await Promise.all(racing);
      const [retained] = await sql`select
        (select count(*)::int from submissions where petition_id=${petition.petitionId} and (ciphertext is not null or sealed_statement is not null)) as signatures,
        (select count(*)::int from withdrawal_notices where petition_id=${petition.petitionId} and sealed_statement is not null) as notices`;
      expect(retained).toEqual({ signatures: 0, notices: 0 });
      expect(await sql`select 1 from removals where petition_id=${petition.petitionId}`).toHaveLength(1);
      expect(await split.intake.seal(new Date("2100-01-01"), h.context.storage)).toEqual([]);
      // Replay must not restore payloads or invalidate the completed publication.
      await split.publish(h.context);
      const [afterReplay] = await sql`select
        (select count(*)::int from submissions where petition_id=${petition.petitionId} and ciphertext is not null) as signatures,
        (select count(*)::int from withdrawal_notices where petition_id=${petition.petitionId} and sealed_statement is not null) as notices`;
      expect(afterReplay).toEqual({ signatures: 0, notices: 0 });
      // A removal that wins suppresses the import; an import that wins publishes, and removal then erases it.
      expect(await sql`select outcome from intake_operations`).toEqual([
        { outcome: winner === "removal" ? "suppressed" : "published" },
      ]);
    } finally {
      if (unlock) await unlock();
      await Promise.allSettled(racing);
      await h.close();
    }
  },
);
