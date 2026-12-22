// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { watchIntake } from "../src/intake-health.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("restarts once after three consecutive failed intake probes, forgetting failures on recovery", async () => {
  vi.useFakeTimers();
  const probe = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new Error("connection reset"))
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", probe);
  const restart = vi.fn();
  watchIntake(8080, restart);
  await vi.advanceTimersByTimeAsync(5 * 15_000);
  expect(probe).toHaveBeenCalledWith(
    "http://127.0.0.1:8080/readyz/intake",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(restart).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(restart).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(probe).toHaveBeenCalledTimes(6);
});

it("ignores a failed probe that finishes during shutdown", async () => {
  vi.useFakeTimers();
  let fail!: (error: Error) => void;
  const last = new Promise<Response>((_, reject) => (fail = reject));
  const probe = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("connection reset"))
    .mockRejectedValueOnce(new Error("connection reset"))
    .mockReturnValueOnce(last);
  vi.stubGlobal("fetch", probe);
  const restart = vi.fn();
  const stop = watchIntake(3000, restart);
  await vi.advanceTimersByTimeAsync(45_000);
  stop();
  fail(new Error("server closed"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(restart).not.toHaveBeenCalled();
});
