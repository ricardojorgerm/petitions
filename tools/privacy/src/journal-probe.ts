// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The node's own journal writer, run on the privacy probe's Valkey: the log grows by the same amount in an idle second
 * and a one-signature second; a slot is deleted with a rewrite. `journal-probe.py` runs this and reads the files.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { openValkeyJournal } from "../../../packages/adapter-postgres/src/scratch/journal/valkey.ts";

const [url, container, deletedMarker, keptMarker] = process.argv.slice(2);
if (!url || !container || !deletedMarker || !keptMarker)
  throw new Error("usage: journal-probe.ts <valkey url> <container> <deleted marker> <kept marker>");

/** About one signature's encoded size. */
const SIGNATURE_BYTES = 3_500;
const LOG = "/data/appendonlydir/*.incr.aof";

/** The size of Valkey's log increment, read 300 ms after the next whole second: once that second's block is in it. */
async function logSizeAfterTick(): Promise<number> {
  await sleep(1000 - (Date.now() % 1000) + 300);
  const [size, ...modified] = execFileSync("docker", ["exec", container!, "sh", "-c", `stat -c "%s %y" ${LOG}`])
    .toString()
    .trim()
    .split(" ");
  console.log(`LOG FILE modified ${modified.join(" ")}, size ${size}`);
  return Number(size);
}

let slot = 1;
const journal = await openValkeyJournal(url, {
  currentSlot: () => slot,
  checkpoint: () => new Uint8Array(),
  claim: async () => undefined,
});
try {
  const before = await logSizeAfterTick();
  const afterIdle = await logSizeAfterTick();
  const answered = journal.append(randomBytes(SIGNATURE_BYTES));
  const afterOne = await logSizeAfterTick();
  await answered;
  console.log(`GROWTH PER TICK idle ${afterIdle - before} bytes, one signature ${afterOne - afterIdle} bytes`);
  if (afterOne - afterIdle !== afterIdle - before) throw new Error("a one-signature second grew the log differently");

  await journal.append(Buffer.from(deletedMarker));
  slot = 2;
  await journal.append(Buffer.from(keptMarker));
  await journal.deleteSlots([1]);
  console.log("DELETED slot 1, and Valkey's log rewrite has finished");
} finally {
  await journal.close();
}
