// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A publication that starts a new ticket epoch applies the epoch's parameters to settings of its own: the
 * settings every request reads take them, as a new snapshot, only after main commits. The marker keeps the cutoff with the
 * slot length it was computed with, even when the new epoch changes that length.
 */
import { expect, it } from "vitest";
import { changeLimits, currentLimits, ensureTicketEpochs } from "@petitions/core";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { createHarness, noChallenge } from "@petitions/test-helpers/integration/harness";

it.skipIf(!hasScratchJournals)(
  "a failed publication leaves the epoch's parameters out of the settings in force",
  async () => {
    const h = await createHarness({ anonymityFloor: 3 });
    const main = h.database.sql;
    try {
      await ensureTicketEpochs(h.context);
      const { values, revision } = await currentLimits(h.context);
      const next = { ...values.nextProtocol, anonymityFloor: 5, slotMinutes: 10 };
      const changed = await changeLimits(h.context, {
        values: { ...values, nextProtocol: next },
        expectedRevision: revision,
        credentialId: "admin",
        evidence: "{}",
        claim: noChallenge,
      });
      expect(changed.ok).toBe(true);
      // The epoch after next takes the change; two epochs on, it is the current one.
      const days = h.context.config.windows.ticketEpochIssuanceDays;
      h.clock.advanceDays(days);
      await ensureTicketEpochs(h.context);
      h.clock.advanceDays(days);
      expect(h.context.settings().anonymityFloor).toBe(3);
      expect(h.context.settings().slotMinutes).toBe(15);

      const split = await splitPublication({ main, context: h.context });
      // The marker update is the publication's last write, after the epoch has been applied.
      await main.unsafe(`create function refuse_marker() returns trigger language plpgsql as
        $$ begin raise exception 'marker refused'; end $$`);
      await main.unsafe(`create trigger refuse_marker before update on publication_state
        for each row execute function refuse_marker()`);
      await expect(split.publish(h.context)).rejects.toThrow("marker refused");
      expect(h.context.settings().anonymityFloor).toBe(3);
      expect(h.context.settings().slotMinutes).toBe(15);

      await main.unsafe(`drop trigger refuse_marker on publication_state`);
      const held = h.context.settings();
      await split.publish(h.context);
      expect(h.context.settings().anonymityFloor).toBe(5);
      expect(h.context.settings().slotMinutes).toBe(10);
      // A reader that took the settings before the commit keeps what it read, and the config never changes.
      expect(held).toMatchObject({ anonymityFloor: 3, slotMinutes: 15 });
      expect(h.context.config).toMatchObject({ anonymityFloor: 3, windows: { slotMinutes: 15 } });
      const [marker] = await main<{ cutoff: Date; slotMinutes: number }[]>`
        select cutoff, slot_minutes from publication_state where singleton`;
      expect(marker!.slotMinutes).toBe(15);
      expect(marker!.cutoff.getTime() % (15 * 60_000)).toBe(0);
      // Publishing again at the same cutoff keeps the epoch's parameters.
      await split.publish(h.context);
      expect(h.context.settings()).toMatchObject({ anonymityFloor: 5, slotMinutes: 10 });
    } finally {
      await h.close();
    }
  },
);
