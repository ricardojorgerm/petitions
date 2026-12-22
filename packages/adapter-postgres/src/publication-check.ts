// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Publication's check of its own work, in its transaction, before main commits it: the closed slots' submissions are
 * all in their logs and nothing else is, their queues are empty, each group's changes follow its last logged one
 * without a gap, and the public clock did not go back. A failure throws, so the transaction rolls back whole and
 * scratch keeps its batches. Every read follows what the publication touched, by an index: none grows with the logs.
 */
import type { IntakeOperation } from "@petitions/core";
import type { SqlQueries } from "./connection.ts";
import type { PublicationMarker } from "./public-projection.ts";
import { slotsClosedBy } from "./submissions.ts";

/** A publication whose work does not add up. Nothing of it was committed. */
export class PublicationCheckFailed extends Error {
  // What the scheduler's log line shows of a failed tick.
  override name = "PublicationCheckFailed";
  constructor(what: string) {
    super(`publication refused to commit: ${what}`);
  }
}

type Counts = Map<string, number>;
const add = (counts: Counts, key: string, count = 1) => counts.set(key, (counts.get(key) ?? 0) + count);

/** Each petition's newest log entry number: one index lookup per petition. */
async function logHeads(sql: SqlQueries, petitionIds: readonly string[]): Promise<Counts> {
  const rows = await sql<{ id: string; head: number }[]>`select id,
      coalesce((select max(seq) from submissions_log where petition_id = id), 0)::int as head
    from unnest(${[...petitionIds]}::uuid[]) as id`;
  return new Map(rows.map((row) => [row.id, row.head]));
}

/**
 * Reads where the publication starts from (call it under the intake lock, before the import), and returns
 * the check to run once the publication has written everything, marker included.
 */
export async function beginPublicationCheck(
  sql: SqlQueries,
  cutoff: Date,
  operations: readonly IntakeOperation[],
  groupIds: readonly string[],
) {
  const closed = slotsClosedBy(sql, cutoff);
  // What each log is owed: the entries already queued for the closed slots, then the batch's submissions.
  const owed: Counts = new Map();
  for (const row of await sql<{ petitionId: string; count: number }[]>`
    select petition_id, count(*)::int as count from submissions_log_queue where ${closed} group by petition_id`)
    add(owed, row.petitionId, row.count);
  const submissions = operations.filter((op) => op.kind === "submission");
  for (const op of submissions) add(owed, op.row.petitionId, 0);
  const headsBefore = await logHeads(sql, [...owed.keys()]);
  const groupsBefore = new Map<string, { batchNo: number; size: number }>();
  for (const groupId of groupIds) {
    const [logged] = await sql<{ batchNo: number; size: number }[]>`select batch_no, size from group_roots
      where group_id = ${groupId} and logged order by batch_no desc limit 1`;
    groupsBefore.set(groupId, logged ?? { batchNo: 0, size: 0 });
  }

  return async (suppressed: readonly string[], before: PublicationMarker | undefined, after: PublicationMarker) => {
    const fail = (what: string): never => {
      throw new PublicationCheckFailed(what);
    };
    const dropped = new Set(suppressed);
    for (const op of submissions) if (!dropped.has(op.id)) add(owed, op.row.petitionId);
    const headsAfter = await logHeads(sql, [...owed.keys()]);
    for (const [petitionId, count] of owed) {
      const logged = headsAfter.get(petitionId)! - headsBefore.get(petitionId)!;
      if (logged !== count) fail(`petition ${petitionId} was owed ${count} log entries and got ${logged}`);
    }
    const [left] = await sql<{ submissions: boolean; transparency: boolean }[]>`select
      exists (select 1 from submissions_log_queue where ${closed}) as submissions,
      exists (select 1 from transparency_queue where ${closed}) as transparency`;
    if (left!.submissions || left!.transparency) fail("a closed slot's queue was not emptied");
    for (const [groupId, from] of groupsBefore) {
      // The changes since the last logged one: this publication's, and none that it did not log.
      const [since] = await sql<
        { roots: number; first: number; last: number; size: number; unlogged: boolean; leaves: number }[]
      >`select count(*)::int as roots, min(batch_no) as first, max(batch_no) as last, max(size) as size,
          coalesce(bool_or(not logged and ${closed}), false) as unlogged,
          (select count(*)::int from identity_commitments
            where group_id = ${groupId} and batch_no > ${from.batchNo}) as leaves
        from group_roots where group_id = ${groupId} and batch_no > ${from.batchNo}`;
      const { roots, first, last, size, unlogged, leaves } = since!;
      if (roots === 0 ? leaves !== 0 : first !== from.batchNo + 1 || last - first + 1 !== roots)
        fail(`group ${groupId} does not continue from its change ${from.batchNo}`);
      if (roots > 0 && size - from.size !== leaves) fail(`group ${groupId} grew by other than its new leaves`);
      if (unlogged) fail(`group ${groupId} has a closed slot's change that was not logged`);
    }
    if (
      after.cutoff.getTime() !== cutoff.getTime() ||
      after.intakeReplayFloor?.getTime() !== cutoff.getTime() ||
      (before && (after.cutoff < before.cutoff || after.cutoff < (before.intakeReplayFloor ?? before.cutoff)))
    )
      fail(`the public clock would read ${after.cutoff.toISOString()}, not ${cutoff.toISOString()}`);
  };
}
