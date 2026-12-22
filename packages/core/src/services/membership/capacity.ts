// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The daily capacity line, a content-free log line the operator routes to their alerting: mostly about the
 * members' group (its fill, admissions, a renewal's closing day), with the day's new accounts, publications
 * and the database's size beside it.
 */
import { SITE_WIDE } from "../../budgets.ts";
import { addDays, toDayString } from "../../dates.ts";
import { MEMBERS_GROUP } from "../../constants.ts";
import { today, type CoreContext } from "../../context.ts";

/** Group fill at which the capacity line asks for attention. */
export const GROUP_FILL_WARNING = 0.8;

/**
 * Counts only, nothing about anyone. Starts with `capacity-warning` at `GROUP_FILL_WARNING`, in time for a renewal,
 * a cap or a deeper tree; during a renewal, says when the older generation closes at the latest.
 */
export async function capacityAlertLine(context: CoreContext): Promise<string> {
  const yesterday = addDays(today(context), -1);
  const generations = (await context.storage.listGroupGenerations(MEMBERS_GROUP)).filter((row) => !row.closedAt);
  const leaves = await context.storage.countGroupLeaves(generations[0]?.groupId ?? MEMBERS_GROUP);
  const closing = generations.slice(1).find((row) => row.overlapUntil);
  const fill = leaves / 2 ** context.config.treeDepth;
  const megabytes = Math.round((await context.storage.databaseBytes()) / 1_000_000);
  // Admissions and the busiest email domain's share of them, the domain never named.
  const admissions = await context.storage.budgetSpent("admission", SITE_WIDE, yesterday);
  const top = await context.storage.topBudgetSpender("admission-domain", yesterday);
  const share = top && admissions > 0 ? `${Math.round((top.spent / admissions) * 100)}%` : "0%";
  return [
    fill >= GROUP_FILL_WARNING ? "capacity-warning" : "capacity",
    `accounts-yesterday=${await context.storage.countAccountsCreatedOn(yesterday)}`,
    `publications-yesterday=${await context.storage.countPublicationsOn(yesterday)}`,
    `admissions-yesterday=${admissions}`,
    `top-domain-share=${share}`,
    `database-mb=${megabytes}`,
    `group-fill=${(fill * 100).toFixed(1)}%`,
    ...(closing?.overlapUntil ? [`renewal-closes=${toDayString(closing.overlapUntil)}`] : []),
  ].join(" ");
}
