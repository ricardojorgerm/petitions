// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Where the client build writes: a new directory beside the output, put in the output's place only once the
 * build has finished. A build that fails, or is stopped, leaves the previous output as it was, so a server
 * started meanwhile never finds a half-written build.
 */
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Builds in a staging directory beside `target`, swapped in only once `build` succeeds; on failure `target` stays. */
export async function replaceWhenBuilt(target: string, build: (directory: string) => Promise<void>): Promise<void> {
  const staging = mkdtempSync(join(dirname(target), `.${basename(target)}.next-`));
  // Readable by the server as a directory made by mkdir would be, not only by the user who built it.
  chmodSync(staging, 0o755);
  try {
    await build(staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  // Two renames: the old output steps aside, the new one takes its name, then the old one goes.
  const previous = existsSync(target) ? `${staging}.previous` : undefined;
  if (previous) renameSync(target, previous);
  renameSync(staging, target);
  if (previous) rmSync(previous, { recursive: true, force: true });
}
