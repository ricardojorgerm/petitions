// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { defineConfig } from "@playwright/test";

const port = Number(process.env["E2E_PORT"] ?? 3200);
const fast = Boolean(process.env["E2E_FAST"]);
const hasScratch = Boolean(process.env["SCRATCH_VALKEY_TEST_URL"]);
/** The one test that needs two scratch nodes: one of them stops answering. */
const ownerAway = /node stops answering/;
/** The specs that also run on split storage, beside the one that needs it. */
const splitSpecs = ["private-admission", "flows", "guest-signing"].map((name) => `**/${name}.spec.ts`);

/** A server of its own for one storage mode, on `serverPort`. */
const server = (serverPort: number, env: Record<string, string> = {}) => ({
  command: "node tests/e2e/server.ts",
  url: `http://localhost:${serverPort}/`,
  // Locally, a server already running on the port is reused (start it once with `node tests/e2e/server.ts`).
  reuseExistingServer: !process.env["CI"],
  timeout: 60_000,
  // The server drops its test schemas on SIGTERM; without this Playwright kills it outright and they stay.
  gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10_000 },
  env: { ...env, E2E_PORT: String(serverPort) },
});

const mode = (name: string, serverPort: number) => ({
  name,
  use: { baseURL: `http://localhost:${serverPort}` },
});

// Storage modes: direct (the default), and, where SCRATCH_VALKEY_TEST_URL is set, split (one scratch node) and
// cutover (two scratch nodes, each with its journal).
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 600_000,
  // E2E_FAST=1 for local debugging: failures report in seconds instead of a minute.
  expect: { timeout: fast ? 8_000 : 60_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    locale: "pt-PT",
    trace: "retain-on-failure",
    actionTimeout: fast ? 10_000 : 60_000,
  },
  projects: [
    { ...mode("direct", port), testIgnore: "**/private-admission.spec.ts", grepInvert: ownerAway },
    ...(hasScratch ? [{ ...mode("split", port + 1), testMatch: splitSpecs, grepInvert: ownerAway }] : []),
    ...(hasScratch ? [{ ...mode("cutover", port + 2), testMatch: "**/attempts.spec.ts", grep: ownerAway }] : []),
  ],
  webServer: [
    server(port),
    ...(hasScratch ? [server(port + 1, { E2E_SPLIT_STORAGE: "1" })] : []),
    ...(hasScratch ? [server(port + 2, { E2E_SPLIT_STORAGE: "1", E2E_SCRATCH_CUTOVER: "1" })] : []),
  ],
});
