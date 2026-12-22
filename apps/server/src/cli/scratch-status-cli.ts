// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm scratch:status`: prints the scratch registry as main records it (the nodes and the shards), as JSON. It
 * reads only.
 */
import { readScratchStatus } from "@petitions/adapter-postgres";
import { mainDatabaseUrl, runCommand } from "./run.ts";

await runCommand({
  options: {},
  positionals: 0,
  settings({ environment }) {
    const url = mainDatabaseUrl(environment);
    return { url };
  },
  async run({ url }, open) {
    const main = open(url, { max: 1, connectTimeoutSeconds: 3, settings: { statement_timeout: "5000" } });
    const status = await readScratchStatus(main);
    process.stdout.write(JSON.stringify(status, null, 2) + "\n");
  },
  failure: () => "Could not read scratch status from main. Check connectivity and run the database migrations.",
});
