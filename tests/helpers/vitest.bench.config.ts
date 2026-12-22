// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Runner configuration for opt-in benchmarks (`pnpm bench:*`), kept outside the default test suite. */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{apps,packages}/*/bench/**/*.test.ts"],
    globalSetup: ["tests/helpers/stale-schemas.ts"],
    testTimeout: 600_000,
    hookTimeout: 60_000,
  },
});
