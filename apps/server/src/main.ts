// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The server's entry point: settings from the environment, then the shared boot in start.ts (as the local demo). */
import { errorDetails, errorName } from "./error-text.ts";
import { settingsFromEnvironment, startServer } from "./start.ts";

// A failure nothing handled ends the process, saying what kind it was and nothing else: Node's own report would
// print the whole message and stack.
for (const event of ["uncaughtException", "unhandledRejection"] as const)
  process.on(event, (error) => {
    console.error(`${event}: ${errorName(error)}`);
    process.exit(1);
  });

try {
  await startServer(await settingsFromEnvironment(process.env));
} catch (error) {
  console.error(errorDetails(error));
  process.exit(1);
}
