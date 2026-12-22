// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Publication refuses a batch that would spend a ticket, or use a withdrawal place, main already holds, and
 * leaves no trace of the attempt.
 */
import { expect, it } from "vitest";
import { sha256 } from "@petitions/crypto";
import type { IntakeOperation, StorageOperations } from "@petitions/core";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  withdraw,
  openLog,
} from "@petitions/test-helpers/integration/actors";

it.skipIf(!hasScratchJournals)(
  "refuses to import a signature whose ticket main already shows as spent, and commits nothing",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      const other = await registerMember(h);
      await openLog(h);
      const petition = await publish(h, author, { slug: "conflicting-ticket" });
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const before = await h.database.countSubmissions(petition.petitionId);

      // Two signatures in one batch, so the refusal must also hold back the one without a conflict.
      const conflicting = await prepareSignature(h, signer, petition, { fullName: "Synthetic conflicting signer" });
      const innocent = await prepareSignature(h, other, petition, { fullName: "Synthetic innocent signer" });
      expect((await submitBody(h, conflicting.body)).ok).toBe(true);
      expect((await submitBody(h, innocent.body)).ok).toBe(true);
      // A ticket spent in main by another path after scratch acknowledged it: a protocol fault.
      const ticketHash = await sha256(conflicting.ticket.token);
      await main`insert into spent_tickets (ticket_hash, epoch_id) values (${ticketHash}, ${conflicting.body.ticket.epochId})`;

      const snapshot = async () => ({
        state: (await main`select cutoff, intake_replay_floor from publication_state where singleton`)[0],
        submissions: await h.database.countSubmissions(petition.petitionId),
        spent: (await main`select count(*)::int as n from spent_tickets`)[0]!.n as number,
        receipts: (await main`select count(*)::int as n from intake_operations`)[0]!.n as number,
        batches: (await main`select count(*)::int as n from intake_batches`)[0]!.n as number,
        log: (await main`select count(*)::int as n from submissions_log_queue`)[0]!.n as number,
      });
      const held = await snapshot();
      h.clock.advanceMinutes(15);
      await expect(split.publish(h.context)).rejects.toThrow(/conflicting finalized ticket/);
      expect(await snapshot()).toEqual(held);

      // Once the conflict is resolved, the same accepted signatures publish exactly once.
      await main`delete from spent_tickets where ticket_hash = ${ticketHash}`;
      await split.publish(h.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 2);
      await split.publish(h.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 2);
    } finally {
      await h.close();
    }
  },
  30_000,
);

it.skipIf(!hasScratchJournals)(
  "refuses to import a withdrawal notice whose place main already shows as used, and commits nothing",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      // A third member, so the group meets the anonymity floor.
      await registerMember(h);
      await openLog(h);
      const petition = await publish(h, author, { slug: "conflicting-place" });
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context });
      await split.publish(h.context);
      // The place this notice uses, as scratch accepted it.
      let place: { day: string; tag: Uint8Array } | undefined;
      h.context.intake = {
        ...split.intake,
        find: split.intake.find.bind(split.intake),
        accept: async (op: IntakeOperation, storage: StorageOperations) => {
          if (op.kind === "withdrawal" && op.rateTag) place = { day: op.row.receivedDay, tag: op.rateTag };
          return split.intake.accept(op, storage);
        },
      } as typeof split.intake;
      const notices = async () =>
        (await main`select count(*)::int as n from withdrawal_notices where petition_id = ${petition.petitionId}`)[0]!
          .n as number;
      const before = await notices();
      expect((await withdraw(h, signer, petition)).result).toEqual({ ok: true, value: undefined });
      expect(place).toBeDefined();
      // The same place used in main by another path after scratch acknowledged the notice: a protocol fault.
      await main`insert into budgets (budget, key, day) values ('withdrawal-place', ${place!.tag}, ${place!.day})`;

      h.clock.advanceMinutes(15);
      await expect(split.publish(h.context)).rejects.toThrow(/conflicting withdrawal place/);
      expect(await notices()).toBe(before);

      // Once the conflict is resolved, the accepted notice publishes exactly once.
      await main`delete from budgets where budget = 'withdrawal-place' and key = ${place!.tag}`;
      await split.publish(h.context);
      await split.publish(h.context);
      expect(await notices()).toBe(before + 1);
    } finally {
      await h.close();
    }
  },
  30_000,
);
