// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The test runner: which tests run, and which source files coverage measures. */
import { defineConfig } from "vitest/config";

/** The executable source files under a source directory: never its notes or data files. */
const sources = (directory: string) => `${directory}/**/*.{ts,mts,cts,js,mjs,cjs}`;

export default defineConfig({
  test: {
    include: ["{apps,packages,plugins,regions,tools}/*/test/**/*.test.ts", "config/**/*.test.ts"],
    globalSetup: ["tests/helpers/stale-schemas.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      // Thresholds apply only where listed below; the rest is reported so that gaps stay visible.
      include: [
        sources("packages/crypto/src"),
        sources("packages/sealed-forms/src"),
        sources("packages/core/src"),
        sources("packages/adapter-postgres/src"),
        sources("apps/server/src"),
        sources("tools/monitor/src"),
        sources("apps/client/src"),
        sources("packages/rendering/src"),
        sources("packages/adapter-smtp/src"),
        sources("packages/adapter-s3/src"),
        sources("regions/*/src"),
      ],
      thresholds: {
        "packages/crypto/src/**": { lines: 100, functions: 100, statements: 100, branches: 95 },
        "packages/sealed-forms/src/**": { lines: 100, functions: 100, statements: 100, branches: 95 },
        "packages/core/src/**": { lines: 90, functions: 90, statements: 90, branches: 85 },
      },
    },
  },
});
