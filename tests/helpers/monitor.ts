// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { vi } from "vitest";
import { runChecks as runMonitor, type MonitorOptions, type MonitorState } from "@petitions/monitor";

/** A monitor run, with the site's answers (`fetcher`) and the time (`now`) a test stands in for: the global fetch and clock. */
export async function runChecks(
  { fetcher, now, ...options }: MonitorOptions & { fetcher?: typeof fetch; now?: () => Date },
  previous: MonitorState,
) {
  if (fetcher) vi.stubGlobal("fetch", fetcher);
  if (now) vi.useFakeTimers({ now: now(), toFake: ["Date"] });
  try {
    return await runMonitor(options, previous);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}
