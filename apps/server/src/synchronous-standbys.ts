// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Whether PostgreSQL's `synchronous_standby_names` makes every standby it names acknowledge each commit. With
 * a separate public read database, a commit that one named standby could acknowledge for another could be
 * answered before the public reader has applied it.
 */

/**
 * True for a single name, or for `N (names)`, `FIRST N (names)` or `ANY N (names)` with N the number of names.
 * False for `*` (any standby), for a bare list of two or more names (PostgreSQL reads it as `FIRST 1`) and for
 * a count smaller than the list.
 */
export function everyNamedStandbyRequired(setting: string): boolean {
  const counted = /^(?:(?:first|any)\s+)?(\d+)\s*\((.*)\)$/is.exec(setting.trim());
  const names: string[] = (counted ? counted[2]! : setting).match(/"(?:[^"]|"")*"|[^\s,"]+/g) ?? [];
  if (names.length === 0 || names.includes("*")) return false;
  return counted ? Number(counted[1]) === names.length : names.length === 1;
}
