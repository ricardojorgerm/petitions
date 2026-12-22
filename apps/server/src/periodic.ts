// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { errorName } from "./error-text.ts";

/**
 * Background work for the scheduler. `tolerated` and `singleFlight` warn once for a run of failures, with the error's
 * class name and nothing more. `singleFlight` runs at most one call at a time and skips while the server drains.
 * `dailyAlerts` writes the operator's content-free alert lines, once a day.
 */
/** Says once for a run of failures (`warning`, then the error's class name); a success ends the run. */
export function failureRun(warning: string, say: (line: string) => void = console.warn) {
  let failing = false;
  return {
    get failing() {
      return failing;
    },
    succeeded() {
      failing = false;
    },
    failed(error: unknown) {
      if (!failing) say(`${warning} (${errorName(error)})`);
      failing = true;
    },
  };
}

/** `work` as a step that never throws: a failure answers `fallback`, and warns once for a run of failures. */
export function tolerated<T>(warning: string, work: () => Promise<T>, fallback: T): () => Promise<T> {
  const run = failureRun(warning);
  return async () => {
    try {
      const result = await work();
      run.succeeded();
      return result;
    } catch (error) {
      run.failed(error);
      return fallback;
    }
  };
}

/**
 * `work` with a deadline that cancels nothing: a call still running `deadlineMilliseconds()` after it started is
 * said once (`say`), and goes on.
 */
export function withDeadline<T>(work: () => Promise<T>, deadlineMilliseconds: () => number, say: () => void) {
  return async (): Promise<T> => {
    const overdue = setTimeout(say, deadlineMilliseconds());
    overdue.unref();
    try {
      return await work();
    } finally {
      clearTimeout(overdue);
    }
  };
}

interface SingleFlight {
  run(): void;
  /** The call in flight, which shutdown waits for. */
  readonly current: Promise<void> | undefined;
}

export function singleFlight<T>(
  work: () => Promise<T>,
  paused: () => boolean,
  failureWarning: string,
  handleResult: (result: T, recovered: boolean) => void | Promise<void>,
): SingleFlight {
  const failures = failureRun(failureWarning);
  let current: Promise<void> | undefined;
  return {
    run() {
      if (paused() || current) return;
      current = work()
        .then(async (result) => {
          await handleResult(result, failures.failing);
          failures.succeeded();
        })
        .catch((error: unknown) => failures.failed(error))
        .finally(() => (current = undefined));
    },
    get current() {
      return current;
    },
  };
}

/** Runs `step` every `milliseconds` until the returned function is called; the timer never keeps the process alive. */
export function every(milliseconds: number, step: () => void): () => void {
  const timer = setInterval(step, milliseconds);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Returns a step for each scheduler tick: once a day, each query's line (when it has one) goes to `alert`.
 * A query counts as done for the day only once it answers, so a transient failure (a database restart, a
 * timeout) is retried on a later tick instead of losing that day's alert.
 */
export function dailyAlerts(
  queries: readonly (() => Promise<string | undefined>)[],
  alert: (line: string) => void,
): (day: string) => Promise<void> {
  const queriedOn: string[] = [];
  return async (day) => {
    for (const [index, query] of queries.entries()) {
      if (queriedOn[index] === day) continue;
      let line: string | undefined;
      try {
        line = await query();
      } catch {
        continue;
      }
      queriedOn[index] = day;
      if (line) alert(line);
    }
  };
}
