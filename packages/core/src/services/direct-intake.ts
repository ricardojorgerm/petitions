// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The direct intake, for a single database (development, the local demo and the tests): each accepted operation goes
 * into main at once, in the caller's transaction, as a batch of one through publication's own import. It holds nothing
 * outside main, so main answers every retry.
 */
import { dayIn, slotStart } from "../dates.ts";
import type { AnonymousIntake } from "../intake.ts";
import { importIntakeOperations } from "./intake-import.ts";

export const directIntake: AnonymousIntake = {
  pendingGroup: async () => [],
  find: async () => false,
  async accept(operation, storage) {
    if (await storage.intakeOperationExists(operation.id)) return "duplicate";
    // The receipt's day is bookkeeping for the retry window: the slot's day in UTC.
    const receiptDay = dayIn(slotStart(operation.slotNo, operation.slotMinutes), "UTC");
    const imported = await importIntakeOperations(storage, [operation], {
      // Imported as it is accepted, so a notice's own day is still the current one: its place is kept.
      // Only a notice's place reads the day.
      publicationDay: operation.kind === "withdrawal" ? operation.row.receivedDay : receiptDay,
      // The request holds its petition for share, as each concurrent signer of it does.
      petitionLock: "share",
    });
    // Its one spend is checked before anything is written. It was spent first, by another operation or by
    // a concurrent exact retry that has committed.
    if (!imported.ok) return (await storage.intakeOperationExists(operation.id)) ? "duplicate" : "spent";
    const outcome = imported.value.suppressed.length ? "suppressed" : "published";
    await storage.recordIntakeReceipt(operation, receiptDay, outcome);
    return "accepted";
  },
};
