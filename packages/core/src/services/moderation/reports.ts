// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The report queue's content-free alert: one log line with the number of open
 * reports and the age of the oldest, nothing else (no petition, reason or text). The operator routes it to
 * their alerting, so a notice does not wait until the next sign-in.
 */
import { daysBetween } from "../../dates.ts";
import { today, type CoreContext } from "../../context.ts";

/** The alert line, or `undefined` when no report is open. */
export async function reportAlertLine(context: CoreContext): Promise<string | undefined> {
  const { count, oldestDay } = await context.storage.summarizeOpenReports();
  if (count === 0 || !oldestDay) return undefined;
  return `reports-open count=${count} oldest-days=${daysBetween(oldestDay, today(context))}`;
}
