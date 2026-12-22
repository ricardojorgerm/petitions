// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { dailyAlerts, singleFlight, tolerated, withDeadline } from "../src/periodic.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("says once that a call is still running at its deadline, lets it finish, and starts no other meanwhile", async () => {
  vi.useFakeTimers();
  const say = vi.fn();
  const ends: (() => void)[] = [];
  const work = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
  const task = singleFlight(
    withDeadline(work, () => 60_000, say),
    () => false,
    "failed",
    () => undefined,
  );
  task.run();
  await vi.advanceTimersByTimeAsync(59_000);
  expect(say).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  task.run();
  expect(say).toHaveBeenCalledTimes(1);
  expect(work).toHaveBeenCalledTimes(1);
  // The late call ends: the next one runs, and one that ends in time says nothing.
  const late = task.current;
  ends[0]!();
  await late;
  task.run();
  expect(work).toHaveBeenCalledTimes(2);
  const inTime = task.current;
  ends[1]!();
  await inTime;
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(say).toHaveBeenCalledTimes(1);
});

it("runs one call at a time and not while paused", async () => {
  let release!: () => void;
  const work = vi.fn(() => new Promise<boolean>((resolve) => (release = () => resolve(true))));
  let paused = true;
  const task = singleFlight(
    work,
    () => paused,
    "failed",
    () => undefined,
  );
  task.run();
  expect(work).not.toHaveBeenCalled();
  paused = false;
  task.run();
  task.run();
  expect(work).toHaveBeenCalledTimes(1);
  const current = task.current;
  release();
  await current;
  expect(task.current).toBeUndefined();
  task.run();
  expect(work).toHaveBeenCalledTimes(2);
});

it("warns once for a run of failures until a result clears the latch", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let fail = true;
  const task = singleFlight(
    async () => {
      if (fail) throw new Error("down");
      return true;
    },
    () => false,
    "copy failed",
    () => undefined,
  );
  const step = async () => {
    task.run();
    await task.current;
  };
  await step();
  await step();
  expect(warn).toHaveBeenCalledTimes(1);
  fail = false;
  await step();
  fail = true;
  await step();
  expect(warn).toHaveBeenCalledTimes(2);
});

it("alerts once a day per query, and retries a query that failed on a later tick", async () => {
  const lines: string[] = [];
  let reportsDown = true;
  const reports = vi.fn(async () => {
    if (reportsDown) throw new Error("timeout");
    return "reports-open 2";
  });
  const capacity = vi.fn(async () => "capacity 1");
  const quiet = vi.fn(async () => undefined);
  const step = dailyAlerts([reports, capacity, quiet], (line) => lines.push(line));

  await step("2026-11-20");
  expect(lines).toEqual(["capacity 1"]);
  reportsDown = false;
  await step("2026-11-20");
  await step("2026-11-20");
  expect(lines).toEqual(["capacity 1", "reports-open 2"]);
  expect([reports, capacity, quiet].map((query) => query.mock.calls.length)).toEqual([2, 1, 1]);

  await step("2026-11-21");
  expect(lines).toEqual(["capacity 1", "reports-open 2", "reports-open 2", "capacity 1"]);
  expect([reports, capacity, quiet].map((query) => query.mock.calls.length)).toEqual([3, 2, 2]);
});

it("answers a fallback for a failing step, warning once per run of failures with the error's class name", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  class LimitsGone extends Error {}
  let fail = true;
  const step = tolerated(
    "limits refresh failed",
    async () => {
      if (fail) throw new LimitsGone("postgres://app:secret@db/main");
      return "fresh";
    },
    "stale",
  );
  await expect(step()).resolves.toBe("stale");
  await expect(step()).resolves.toBe("stale");
  expect(warn.mock.calls).toEqual([["limits refresh failed (LimitsGone)"]]);
  fail = false;
  await expect(step()).resolves.toBe("fresh");
  fail = true;
  await step();
  expect(warn).toHaveBeenCalledTimes(2);
});
