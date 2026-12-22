// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Append-only public hash chains: the per-petition submissions log and the site-wide transparency log. Each entry hash
 * is `H(L(log) ‖ previousHash ‖ entry)`, so anyone holding the log can detect removed or reordered entries. An
 * author's publication is appended in the transaction that publishes it. Every other entry is queued with only its slot
 * of the public clock and appended when the slot closes, sorted by hash within it: the logs say in which slot something
 * happened, never when within it or in what order.
 */
import { GENESIS_HASH, LABELS, canonicalize, chainHash, sha256, toHex, utf8 } from "@petitions/crypto";
import { siteDay, today, type CoreContext } from "../../context.ts";
import { compareSlots, slotNumber, type Day } from "../../dates.ts";
import type { StorageOperations } from "../../ports.ts";
import { parsePublishEvidence, type LogEntry, type QueuedSubmissionsLogRow } from "../../rows.ts";
import type {
  QueuedTransparencyRow,
  TransparencyBody,
  TransparencyKind,
  TransparencyPayloads,
  TransparencyRow,
} from "../../transparency.ts";

/** The day and the slot of the public clock an entry belongs to. */
export interface LogSlot {
  day: Day;
  slotNo: number;
  slotMinutes: number;
}

/** The slot holding `at`, and the site day it is in: both from the one instant, so neither strays past midnight. */
export function logSlotAt(context: Pick<CoreContext, "settings">, at: Date): LogSlot {
  const slotMinutes = context.settings().slotMinutes;
  return { day: siteDay(context, at), slotNo: slotNumber(at, slotMinutes), slotMinutes };
}

/**
 * The slot an anonymous operation is filed in, inside its transaction: the public clock's, but never one that
 * publication has closed (publication shares the lock, and a lagging replica's wall clock may still be behind
 * its cutoff), nor one before the slot that ends at `earliestPublication`.
 */
export async function intakeSlot(
  context: Pick<CoreContext, "clock" | "settings">,
  transaction: Pick<StorageOperations, "publicationCutoff">,
  earliestPublication?: Date,
): Promise<LogSlot> {
  const cutoff = await transaction.publicationCutoff();
  // The slot that ends at the earliest publication boundary holds the instant just before it.
  const beforeBoundary = (earliestPublication?.getTime() ?? 0) - 1;
  return logSlotAt(context, new Date(Math.max(context.clock.now().getTime(), cutoff.getTime(), beforeBoundary)));
}

/** Queues one submissions-log entry for the slot boundary. Must run inside a transaction. */
export async function queueSubmissionsLogEntry(
  context: Pick<CoreContext, "clock" | "settings">,
  transaction: StorageOperations,
  petitionId: string,
  ciphertextHash: Uint8Array,
): Promise<void> {
  await transaction.queueSubmissionsLog({
    petitionId,
    ciphertextHash,
    ...(await intakeSlot(context, transaction)),
  });
}

/** The JCS body an entry of `kind` chains: its own fields, and its kind's values under `data`. */
export const transparencyBody = <K extends TransparencyKind>(
  kind: K,
  petitionId: string | null,
  day: Day,
  data: TransparencyPayloads[K],
): string => canonicalize({ kind, petitionId, day, data } satisfies TransparencyBody<K>);

/** Queues one transparency entry for the boundary of `slot` (by default `intakeSlot`). Must run inside a transaction. */
export async function queueTransparencyEntry<K extends TransparencyKind>(
  context: Pick<CoreContext, "clock" | "settings">,
  transaction: StorageOperations,
  kind: K,
  petitionId: string | null,
  data: TransparencyPayloads[K],
  slot?: LogSlot,
): Promise<void> {
  slot ??= await intakeSlot(context, transaction);
  await transaction.queueTransparency({
    slotNo: slot.slotNo,
    slotMinutes: slot.slotMinutes,
    day: slot.day,
    kind,
    petitionId,
    payload: transparencyBody(kind, petitionId, slot.day, data),
  });
}

/** Appends one entry after the log's head. Must run inside a transaction, which holds the log's lock until commit. */
async function appendTransparency(
  transaction: StorageOperations,
  last: LogEntry | undefined,
  row: Omit<TransparencyRow, "seq" | "entryHash">,
): Promise<LogEntry> {
  const entry = {
    ...row,
    seq: (last?.seq ?? 0) + 1,
    entryHash: await chainHash(LABELS.transparencyLog, last?.entryHash ?? GENESIS_HASH, utf8(row.payload)),
  };
  await transaction.insertTransparencyEntry(entry);
  return entry;
}

/** Slot by slot (`compareSlots`), and by hash within a slot. */
async function inSlotOrder<T extends { slotNo: number; slotMinutes: number }>(
  rows: T[],
  hashOf: (row: T) => Promise<string>,
): Promise<T[]> {
  const keyed = await Promise.all(rows.map(async (row) => ({ row, hash: await hashOf(row) })));
  keyed.sort(
    (left, right) =>
      compareSlots(left.row, right.row) || (left.hash < right.hash ? -1 : left.hash > right.hash ? 1 : 0),
  );
  return keyed.map(({ row }) => row);
}

/** A new log opens with the author's signature, named by the publication evidence, whatever its hash. */
async function authorFirst(
  transaction: StorageOperations,
  petitionId: string,
  rows: QueuedSubmissionsLogRow[],
): Promise<void> {
  const version = await transaction.getPetitionVersion(petitionId);
  const authorHash = version && parsePublishEvidence(version).authorCiphertextHash;
  const author = rows.findIndex((row) => toHex(row.ciphertextHash) === authorHash);
  if (author > 0) rows.unshift(...rows.splice(author, 1));
}

/**
 * Appends every queued entry of the closed slots to its chain, in slot order and by hash within a slot.
 * Must run inside a transaction: the queue rows go and the chains grow together.
 */
export async function appendClosedSlots(
  context: Pick<CoreContext, "clock">,
  transaction: StorageOperations,
): Promise<number> {
  const now = context.clock.now();
  // Held until commit: one boundary is appended at a time, whole.
  let last = await transaction.lockTransparencyLog();
  const transparency = await inSlotOrder<QueuedTransparencyRow>(
    await transaction.takeQueuedTransparency(now),
    async (row) => toHex(await sha256(utf8(row.payload))),
  );
  for (const { day, kind, petitionId, payload } of transparency)
    last = await appendTransparency(transaction, last, { day, kind, petitionId, payload });

  const submissions = await inSlotOrder<QueuedSubmissionsLogRow>(
    await transaction.takeQueuedSubmissionsLog(now),
    // A record signed again repeats its hash: its entries go by day, whatever order the queue gives them.
    async (row) => `${toHex(row.ciphertextHash)}${row.day}`,
  );
  const byPetition = new Map<string, QueuedSubmissionsLogRow[]>();
  for (const row of submissions) {
    const batch = byPetition.get(row.petitionId);
    if (batch) batch.push(row);
    else byPetition.set(row.petitionId, [row]);
  }
  for (const [petitionId, rows] of byPetition) {
    let previous = await transaction.lockSubmissionsLog(petitionId);
    if (!previous) await authorFirst(transaction, petitionId, rows);
    // The chain is computed here; the rows then go in one statement, not one per signature.
    const entries = [];
    for (const row of rows) {
      const entryHash = await chainHash(LABELS.submissionsLog, previous?.entryHash ?? GENESIS_HASH, row.ciphertextHash);
      const seq = (previous?.seq ?? 0) + 1;
      entries.push({ petitionId, seq, ciphertextHash: row.ciphertextHash, entryHash, day: row.day });
      previous = { seq, entryHash };
    }
    await transaction.insertSubmissionsLogEntries(entries);
  }
  return transparency.length + submissions.length;
}

/** Explicitly public authorship is immediate; anonymous activity still uses closed-slot queues. */
export async function appendPublicationNow(
  context: Pick<CoreContext, "clock" | "settings">,
  transaction: StorageOperations,
  petitionId: string,
  data: TransparencyPayloads["publish"],
): Promise<void> {
  const day = today(context);
  await appendTransparency(transaction, await transaction.lockTransparencyLog(), {
    day,
    kind: "publish",
    petitionId,
    payload: transparencyBody("publish", petitionId, day, data),
  });
}
