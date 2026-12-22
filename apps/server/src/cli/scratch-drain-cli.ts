// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm scratch:drain <node>` marks a scratch node (its id, as `pnpm scratch:status` prints it) as leaving and waits
 * while its server hands its shards over and leaves main's list. The node does the work: this only asks and reports.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { readScratchStatus, setNodeDraining } from "@petitions/adapter-postgres";
import { mainDatabaseUrl, runCommand } from "./run.ts";
import { errorName } from "../error-text.ts";

/** How long the command watches a node leave before it stops watching. */
const WATCH_SECONDS = 300;

await runCommand({
  options: {},
  positionals: 1,
  settings({ positionals: [node], environment }) {
    const url = mainDatabaseUrl(environment);
    if (!node) throw new Error("Pass the node's id, as pnpm scratch:status prints it");
    return { url, node };
  },
  async run({ url, node }, open) {
    const main = open(url, { max: 1, connectTimeoutSeconds: 3, settings: { statement_timeout: "5000" } });
    if (!(await setNodeDraining(main, node, true))) {
      process.stderr.write("Main lists no such scratch node.\n");
      return 1;
    }
    let said: string | undefined;
    for (let waited = 0; waited < WATCH_SECONDS; waited++) {
      const listed = (await readScratchStatus(main)).nodes.find(({ id }) => id === node);
      if (!listed) {
        process.stdout.write(
          "The node handed everything over and left. Stop its server; started again, it joins again.\n",
        );
        return 0;
      }
      const line = `The node owns ${listed.owns} shards and holds copies of ${listed.holds}.\n`;
      if (line !== said) process.stdout.write(line);
      said = line;
      await sleep(1_000);
    }
    process.stderr.write(
      "The node is still listed. It goes on leaving by itself once its server runs and another node can take its shards; restart its server to keep it instead.\n",
    );
    return 1;
  },
  failure: (error) => `Scratch drain failed (${errorName(error)}). Run it again: it asks for the same thing.`,
});
