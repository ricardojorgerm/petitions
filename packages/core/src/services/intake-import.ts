// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How accepted anonymous operations enter main: one implementation, for publication's import of a sealed
 * batch and for the direct intake's batch of one, so main ends the same either way. Receipts and batch
 * envelopes are the caller's: each intake keeps its own record of what it accepted.
 */
import { toHex } from "@petitions/crypto/primitives";
import type { Day } from "../dates.ts";
import { err, ok, type Result } from "../result.ts";
import type { StorageOperations } from "../ports.ts";
import type { IntakeOperation, PetitionRow } from "../rows.ts";
import { applyReservedGroupChange } from "./membership/pending-group.ts";
import { isErased } from "../visibility.ts";

/**
 * Something an operation spends was spent first. Found before any row the operations would add is written,
 * but after earlier spends of the same call, which the caller's transaction must undo.
 */
export type IntakeSpendConflict = "finalized ticket" | "withdrawal place" | "reserved admission";

export interface IntakeImport {
  /**
   * The site day this import happens on. A withdrawal place of an earlier day can no longer be used, so only
   * the current day's places are kept.
   */
  publicationDay: Day;
  /**
   * How the petitions the operations sign or withdraw from are held. Publication takes them for update; the
   * direct intake keeps the request's share lock, which every concurrent signer of the petition also holds,
   * so upgrading it would deadlock two of them.
   */
  petitionLock: "share" | "update";
}

/**
 * Writes accepted operations into main, holding the anonymous-intake lock (exclusive for publication;
 * shared, with the family's membership-intake lock for group changes, for the direct intake). Returns the
 * ids of operations accepted but not published: work on a removed or purged petition; or the spend that was used first.
 */
export async function importIntakeOperations(
  storage: StorageOperations,
  operations: readonly IntakeOperation[],
  { publicationDay, petitionLock }: IntakeImport,
): Promise<Result<{ suppressed: string[] }, IntakeSpendConflict>> {
  // Serialize payload checks/inserts with takedown and lifecycle erasure. Lock in one order; publication
  // uses UPDATE up front: its later lifecycle jobs in the same transaction must not upgrade shared locks
  // while a concurrent moderator is already waiting for an exclusive lock.
  const petitions = new Map<string, PetitionRow | undefined>();
  const petitionIds = new Set(
    operations.flatMap((op) => (op.kind === "submission" || op.kind === "withdrawal" ? [op.row.petitionId] : [])),
  );
  for (const id of [...petitionIds].sort()) petitions.set(id, await storage.lockPetition(id, petitionLock));
  const erased = (petitionId: string) => {
    const petition = petitions.get(petitionId);
    return !petition || isErased(petition);
  };
  // Separate independently sorted write phases prevent WAL order pairing ticket spends with rows.
  const submissions = operations.filter((op) => op.kind === "submission");
  const spends = submissions
    .map((op) => ({ key: toHex(op.ticketHash), ticketHash: op.ticketHash, epochId: op.epochId }))
    .sort((a, b) => a.key.localeCompare(b.key));
  if ((await storage.insertSpentTickets(spends)) !== spends.length) return err("finalized ticket");
  // Retain only current-day quota tags, separately from the sealed notices.
  const withdrawalPlaces = operations.flatMap((op) =>
    op.kind === "withdrawal" && op.rateTag && op.row.receivedDay === publicationDay
      ? [{ day: op.row.receivedDay, tag: op.rateTag }]
      : [],
  );
  // As for ticket spends: acceptance checked main for the place, so finding it used here is a protocol
  // fault, and the whole batch waits rather than filing a second notice for one place and day.
  for (const place of withdrawalPlaces.sort((a, b) => toHex(a.tag).localeCompare(toHex(b.tag))))
    if (!(await storage.spendBudget("withdrawal-place", place.tag, place.day, 1))) return err("withdrawal place");
  // Reserved private roots must become exactly the public append-only prefix the browser checked.
  const changes = operations
    .filter((op) => op.kind === "admission" || op.kind === "migration")
    .sort((a, b) => a.groupId.localeCompare(b.groupId) || a.groupRoot.batchNo - b.groupRoot.batchNo);
  // The scheduler applies a group's other changes under the same lock.
  for (const groupId of new Set(changes.map((op) => op.groupId))) await storage.lockGroup(groupId);
  for (const op of changes) if (!(await applyReservedGroupChange(storage, op))) return err("reserved admission");
  const suppressed: string[] = [];
  const imported: Extract<IntakeOperation, { kind: "submission" }>[] = [];
  for (const op of [...operations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (op.kind === "submission") {
      // Takedown may suppress accepted pending content; never resurrect an erased petition.
      if (erased(op.row.petitionId)) suppressed.push(op.id);
      else imported.push(op);
    } else if (op.kind === "withdrawal") {
      if (erased(op.row.petitionId)) suppressed.push(op.id);
      else await storage.insertWithdrawalNotice(op.row);
    }
  }
  // Rows, then their log queue entries, each in operation-id order: no statement per signature, and
  // still no write order that pairs a row with its ticket spend.
  await storage.insertSubmissions(imported.map((op) => op.row));
  await storage.queueSubmissionsLogs(
    imported.map((op) => ({
      submissionId: op.row.id,
      petitionId: op.row.petitionId,
      ciphertextHash: op.ciphertextHash,
      slotNo: op.slotNo,
      slotMinutes: op.slotMinutes,
      day: op.row.receivedDay,
    })),
  );
  return ok({ suppressed });
}
