// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";
import { createCachedReadinessCheck } from "../src/dependencies.ts";

it("reuses a readiness answer, shares one check in flight, and drops the answer when routing changes", async () => {
  let answer = true;
  let calls = 0;
  const pending: (() => void)[] = [];
  const cached = createCachedReadinessCheck(
    async () => {
      calls++;
      await new Promise<void>((resolve) => pending.push(resolve));
      return answer;
    },
    { ttlMilliseconds: 60_000 },
  );

  const first = [cached.check(), cached.check()];
  expect(calls).toBe(1);
  pending.shift()!();
  expect(await Promise.all(first)).toEqual([true, true]);
  // Within the reuse window a public probe does not reach the stores again.
  expect(await cached.check()).toBe(true);
  expect(calls).toBe(1);

  // A routing switch: the cached success must not outlive it.
  answer = false;
  cached.forget();
  const after = cached.check();
  expect(calls).toBe(2);
  pending.shift()!();
  expect(await after).toBe(false);

  // A check that started before a switch is not reused once it finishes.
  answer = true;
  cached.forget();
  const stale = cached.check();
  cached.forget();
  expect(await cached.check()).toBe(false);
  expect(calls).toBe(3);
  pending.shift()!();
  await stale;
  const fresh = cached.check();
  expect(calls).toBe(4);
  pending.shift()!();
  expect(await fresh).toBe(true);
  expect(await cached.check()).toBe(true);
  expect(calls).toBe(4);
});

it("answers not ready when a check exceeds its deadline", async () => {
  const cached = createCachedReadinessCheck(() => new Promise<boolean>(() => {}), {
    ttlMilliseconds: 60_000,
    deadlineMilliseconds: 20,
  });
  expect(await cached.check()).toBe(false);
});

it("keeps answering not ready after the cache expires until the timed-out probe settles", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    let breakConnection!: (error: Error) => void;
    const first = new Promise<boolean>((_, reject) => (breakConnection = reject));
    const probe = vi.fn(() => Promise.resolve(true)).mockReturnValueOnce(first);
    const cached = createCachedReadinessCheck(probe, {
      ttlMilliseconds: 30,
      deadlineMilliseconds: 10,
    });
    const timedOut = cached.check();
    await vi.advanceTimersByTimeAsync(10);
    expect(await timedOut).toBe(false);
    expect(await cached.check()).toBe(false);

    await vi.advanceTimersByTimeAsync(30);
    expect(await cached.check()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);

    breakConnection(new Error("the database connection closed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await cached.check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
