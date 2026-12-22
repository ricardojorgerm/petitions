// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm monitor --site https://peticoes.example [--expected hashes.json] [--state monitor-state.json]`
 * Exits 1 when any check fails, and 3 when every check passes but one raised an alert (a restarted log), which the
 * checkpoint then accepts. Keep the state file between runs to detect rewritten logs and overdue group changes.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { mergeCheckpoint, runChecks, stateToKeep, type MonitorState } from "./checks.ts";

const { values } = parseArgs({
  options: {
    site: { type: "string" },
    intake: { type: "boolean" },
    expected: { type: "string" },
    state: { type: "string", default: "monitor-state.json" },
  },
});
if (!values.site) {
  console.error("usage: monitor --site <origin> [--intake] [--expected hashes.json] [--state file]");
  process.exit(2);
}
const statePath = values.state!;
const readState = (): MonitorState | undefined =>
  existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as MonitorState) : undefined;
const previous: MonitorState = readState() ?? { transparencyHead: null, submissionHeads: {} };

/**
 * Keeps a passing run's checkpoint. Read, comparison and rename happen under an exclusive lock file, so the run that
 * reads the kept checkpoint is the only one that can replace it. A lock left by a dead run is taken over once old; a
 * lock that stays held leaves no checkpoint, so the next run checks from the one before.
 */
async function keepCheckpoint(state: MonitorState): Promise<boolean> {
  const lock = `${statePath}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A lock released since the create failed is not old: removing it could remove the next run's.
      const held = statSync(lock, { throwIfNoEntry: false });
      if (held && held.mtimeMs < Date.now() - STALE_LOCK_MS) rmSync(lock, { force: true });
      else if (attempt === LOCK_ATTEMPTS) return false;
      else if (held) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  try {
    writeWhole(statePath, JSON.stringify(mergeCheckpoint(readState(), state), null, 2));
  } finally {
    rmSync(lock, { force: true });
  }
  return true;
}

/** Replaces `path` in one rename, so a reader never sees half of it, and only once it is on disk. */
function writeWhole(path: string, text: string): void {
  const written = `${path}.${process.pid}.tmp`;
  const file = openSync(written, "w");
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(written, path);
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
const STALE_LOCK_MS = 60_000;
const LOCK_ATTEMPTS = 50;
const expectedBundles = values.expected
  ? (JSON.parse(readFileSync(values.expected, "utf8")) as Record<string, string>)
  : undefined;
const { findings, state } = await runChecks(
  {
    site: values.site,
    ...(values.intake ? { checkIntake: true } : {}),
    ...(expectedBundles ? { expectedBundles } : {}),
  },
  previous,
);
for (const finding of findings)
  console.log(
    `${finding.alert ? "ALERT" : finding.warning ? "warn" : finding.ok ? "ok  " : "FAIL"} ${finding.check}: ${finding.detail}`,
  );
const passed = findings.every((finding) => finding.ok);
const kept = stateToKeep({ findings, state });
if (kept) {
  // Said, not failed: the exit status is about the site, and the next run checks from the checkpoint before.
  if (!(await keepCheckpoint(kept))) console.error(`checkpoint not kept: ${statePath}.lock is held by another run`);
} else {
  // Named by the first failing check and written over by the next run: a failure that lasts days fills no folder.
  const failing = findings.find((finding) => !finding.ok)?.check.replace(/[^a-z0-9]+/gi, "-");
  const evidence = `${statePath}.failure-${failing}.json`;
  writeWhole(evidence, JSON.stringify({ site: values.site, previous, observed: state, findings }, null, 2));
  console.error(`evidence written to ${evidence}`);
}
process.exit(!passed ? 1 : findings.some((finding) => finding.alert) ? 3 : 0);
