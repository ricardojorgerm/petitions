// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One writer at a time across this device's tabs, per lock name (Web Locks), so two tabs cannot both act on
 * the same stored state. Without Web Locks (old browsers, tests), one at a time within this page only, which the
 * site does not otherwise support for these invariants.
 */
const queues = new Map<string, Promise<unknown>>();

/**
 * One writer at a time of a signing attempt's stored state: the attempts history and the links waiting for
 * confirmation. Every read-then-write of them runs inside it, on a fresh reading, so two tabs cannot both
 * reserve a petition and none writes back what another has changed. Not re-entrant.
 */
export const ATTEMPTS_LOCK = "petitions-attempts";
export const attemptsWriter = <T>(work: () => Promise<T>): Promise<T> => exclusive(ATTEMPTS_LOCK, work);

export async function exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks) return locks.request(name, work);
  const run = (queues.get(name) ?? Promise.resolve()).then(work, work);
  queues.set(
    name,
    run.catch(() => undefined),
  );
  return run;
}
