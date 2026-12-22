// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Explore's "gaining momentum" order, computed once per site day into a
 * snapshot so the order is stable for the whole day.
 * Only complete days count: R is the last three days before today, P the
 * three before those.
 */
import { addDays } from "../../dates.ts";
import { today, type CoreContext } from "../../context.ts";

/** Acceleration, damped by 10 so one signature on an empty week does not dominate, plus a small volume term. */
export function momentumScore(recent: number, previous: number): number {
  return (recent - previous) / (recent + previous + 10) + 0.05 * Math.log1p(recent);
}

/** Snapshots older than this are deleted; the page falls back to the latest one it has. */
export const SNAPSHOT_KEEP_DAYS = 7;

/** Computes today's snapshot unless it exists. Safe to call every scheduler tick: it catches up after a missed run. */
export async function runExploreSnapshot(context: CoreContext): Promise<boolean> {
  const day = today(context);
  if ((await context.storage.latestExploreSnapshotDay()) === day) return false;
  const counts = await context.storage.exploreDayCounts(addDays(day, -6), addDays(day, -3), day);
  await context.storage.insertExploreSnapshotAndPrune(
    day,
    counts.map((row) => ({ ...row, score: momentumScore(row.recent, row.previous) })),
    addDays(day, -SNAPSHOT_KEEP_DAYS),
  );
  return true;
}
