// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Scratch journals for tests and the end-to-end server: Valkey databases of their own on the one test Valkey. */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Valkey } from "iovalkey";

const VALKEY_URL = process.env["SCRATCH_VALKEY_TEST_URL"];
/** Valkey's databases: 0 keeps the leases, and each other one is a node's journal while it is leased. */
const DATABASES = 16;
/**
 * How long a lease outlives a holder that no longer renews it: a killed run's leases are free again within a
 * test's timeout. A renewal is a write in the log the journal tests measure, so it is rarer than such a test runs.
 */
const LEASE_SECONDS = 30;
const RENEW_MILLISECONDS = 15_000;

/** Whether a test Valkey is configured: a test that runs scratch nodes skips itself when it is not. */
export const hasScratchJournals = Boolean(VALKEY_URL);

/**
 * An empty Valkey database for one node's journal, which no other test uses until `release`: that ends every
 * connection to it, so a node left running stops, and empties it. A lease not released lapses once its holder is gone.
 * Waits for a database to come free, until `giveUp` aborts.
 */
export async function leaseScratchJournal(giveUp?: AbortSignal): Promise<{ url: string; release(): Promise<void> }> {
  if (!VALKEY_URL) throw new Error("set SCRATCH_VALKEY_TEST_URL to the test Valkey");
  const leases = new Valkey(VALKEY_URL);
  const token = randomUUID();
  let database = 0;
  for (;;) {
    for (let candidate = 1; candidate < DATABASES && !database; candidate++)
      if (await leases.set(`journal-lease:${candidate}`, token, "EX", LEASE_SECONDS, "NX")) database = candidate;
    if (database) break;
    if (giveUp?.aborted) {
      leases.disconnect();
      throw new Error("no scratch journal came free");
    }
    await sleep(200);
  }
  const key = `journal-lease:${database}`;
  const renewal = setInterval(() => void leases.expire(key, LEASE_SECONDS), RENEW_MILLISECONDS).unref();
  const url = `${VALKEY_URL}/${database}`;
  const empty = async () => {
    const clients = (await leases.client("LIST")) as string;
    for (const line of clients.split("\n"))
      if (line.includes(` db=${database} `)) await leases.client("KILL", "ID", line.match(/^id=(\d+)/)![1]!);
    const journal = new Valkey(url);
    await journal.flushdb();
    journal.disconnect();
  };
  await empty();
  return {
    url,
    async release() {
      clearInterval(renewal);
      await empty();
      await leases.del(key);
      leases.disconnect();
    },
  };
}
