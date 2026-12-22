// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The scratch journal on a real Valkey: a block at every whole second, idle or busy, of one size unless it must be
 * longer; an answer only once Valkey has synced it; what was answered survives a kill and a cut-off log; a deleted
 * slot leaves Valkey's live files. The tests measure, pause, reconfigure and kill their Valkey, so they run only on
 * one no other test uses: SCRATCH_VALKEY_TEST_URL names it, started with the journal's settings, and
 * SCRATCH_VALKEY_TEST_CONTAINER its container.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Valkey } from "iovalkey";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { slotNumber } from "@petitions/core";
import { openValkeyJournal, type ValkeyJournal } from "../src/scratch/journal/valkey.ts";
import { relayedJournal, scratchJournal } from "@petitions/test-helpers/integration/scratch";

const baseUrl = process.env["SCRATCH_VALKEY_TEST_URL"];
const container = process.env["SCRATCH_VALKEY_TEST_CONTAINER"];
const SLOT_MINUTES = 60;
/** One signature's encoded size, about. */
const SIGNATURE_BYTES = 3_500;

let admin: Valkey;

/** The journal at `url`, its lists named by the wall clock's slot, with an empty checkpoint and no other process. */
const openJournal = (url: string, currentSlot = () => slotNumber(new Date(), SLOT_MINUTES)) =>
  openValkeyJournal(url, {
    currentSlot,
    checkpoint: () => new Uint8Array(),
    claim: async () => undefined,
  });

/** A journal on an empty database of the test's own. */
async function freshJournal(): Promise<{ url: string; journal: ValkeyJournal }> {
  const url = await scratchJournal();
  return { url, journal: await openJournal(url) };
}

async function restrictedJournal(command: string): Promise<{ url: string; allow(): Promise<void> }> {
  const url = new URL(await scratchJournal());
  const user = `journal-${randomBytes(8).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  await admin.call("ACL", "SETUSER", user, "on", `>${password}`, "~*", "+@all", `-${command}`);
  onTestFinished(async () => void (await admin.call("ACL", "DELUSER", user)));
  url.username = user;
  url.password = password;
  return {
    url: url.href,
    async allow() {
      await admin.call("ACL", "SETUSER", user, `+${command}`);
    },
  };
}

const info = async (section: string) =>
  new Map(
    (await admin.info(section))
      .split("\r\n")
      .filter((line) => line.includes(":"))
      .map((line) => line.split(":") as [string, string]),
  );

/** The size of Valkey's log, read 300 ms after the next whole second: once that second's block is in it. */
async function logSizeAfterTick(): Promise<number> {
  await sleep(1000 - (Date.now() % 1000) + 300);
  return Number((await info("persistence")).get("aof_current_size"));
}

const heldRecords = (journal: ValkeyJournal) => [...journal.held.values()].flat().map((record) => Buffer.from(record));

const docker = (...args: string[]) => execFileSync("docker", args, { maxBuffer: 256 * 1024 * 1024 });

/** Valkey's live files: those its manifest names as the base and the increments, not the history it removes. */
const liveFiles = () =>
  docker(
    "exec",
    container!,
    "sh",
    "-c",
    `cd /data/appendonlydir && cat $(awk '$6 != "h" {print $2}' appendonly.aof.manifest)`,
  );

async function untilLoaded(): Promise<void> {
  for (;;) {
    const loaded = await info("persistence").then(
      (fields) => fields.get("loading") === "0",
      () => false,
    );
    if (loaded) return;
    await sleep(100);
  }
}

describe.skipIf(!baseUrl || !container)("the scratch journal on Valkey", () => {
  beforeAll(() => {
    admin = new Valkey(baseUrl!);
    // Killing the container breaks this connection on purpose; it reconnects by itself.
    admin.on("error", () => {});
  });
  afterAll(() => admin.disconnect());

  it("writes a block every second while idle: over n seconds, n blocks, at most one fewer", async () => {
    const { journal } = await freshJournal();
    try {
      const before = await logSizeAfterTick();
      const start = await logSizeAfterTick();
      const block = start - before;
      let end = start;
      for (let second = 0; second < 5; second++) end = await logSizeAfterTick();
      expect(block).toBeGreaterThan(4096);
      expect([4, 5]).toContain((end - start) / block);
    } finally {
      await journal.close();
    }
  });

  it("grows the log by the same amount in an idle second and a one-signature second, and more in a busier one", async () => {
    const { journal } = await freshJournal();
    try {
      const before = await logSizeAfterTick();
      const afterIdle = await logSizeAfterTick();
      const oneAnswered = journal.append(randomBytes(SIGNATURE_BYTES));
      const afterOne = await logSizeAfterTick();
      await oneAnswered;
      const threeAnswered = Promise.all([1, 2, 3].map(() => journal.append(randomBytes(SIGNATURE_BYTES))));
      const afterThree = await logSizeAfterTick();
      await threeAnswered;
      expect(afterOne - afterIdle).toBe(afterIdle - before);
      expect(afterThree - afterOne).toBeGreaterThan(3 * SIGNATURE_BYTES);
    } finally {
      await journal.close();
    }
  });

  it("answers no record before Valkey has acknowledged the push that holds it", async () => {
    const { journal } = await freshJournal();
    try {
      await admin.call("CLIENT", "PAUSE", "3000", "WRITE");
      let answered = false;
      const answer = journal.append(randomBytes(100)).then(() => {
        answered = true;
      });
      await sleep(2_000);
      expect(answered).toBe(false);
      await answer;
      // The held-back push ran past the seconds after it; the next block carried them.
      expect(journal.skippedTicks).toBeGreaterThan(0);
    } finally {
      await journal.close();
    }
  });

  it("refuses an unanswered write and its waiters, and closes while Valkey stays silent", async () => {
    const relay = await relayedJournal();
    const journal = await openJournal(relay.url);
    try {
      relay.silence();
      const inFlight = journal.append(Buffer.from("in flight"));
      // The write spans the next tick, so these calls wait behind it.
      await sleep(1_200);
      const answers = Promise.allSettled([inFlight, journal.append(Buffer.from("waiting")), journal.settled()]);

      await expect.poll(() => journal.failure, { timeout: 25_000 }).toBeInstanceOf(Error);
      expect(await answers).toEqual(Array(3).fill({ status: "rejected", reason: journal.failure }));
      await expect(journal.append(Buffer.from("later"))).rejects.toBe(journal.failure);
      await journal.close();
    } finally {
      await relay.close();
      await journal.close();
    }
  });

  it("refuses a Valkey that does not run with the journal's settings, naming each", async () => {
    for (const [name, wrong, required] of [
      ["appendfsync", "everysec", "always"],
      ["maxmemory-policy", "allkeys-lru", "noeviction"],
    ] as const) {
      await admin.config("SET", name, wrong);
      try {
        await expect(openJournal(await scratchJournal())).rejects.toThrow(
          `${name} "${required}" (it reports "${wrong}")`,
        );
      } finally {
        await admin.config("SET", name, required);
      }
    }
  });

  it("keeps every answered record when Valkey is killed and started again", async () => {
    const { url, journal } = await freshJournal();
    const answered = randomBytes(SIGNATURE_BYTES);
    await journal.append(answered);
    docker("kill", container!);
    await journal.close();
    docker("start", container!);
    await untilLoaded();
    const reopened = await openJournal(url);
    await reopened.close();
    expect(heldRecords(reopened)).toContainEqual(answered);
  });

  it("drops a block cut short at the end of the log, keeps every answered record, and goes on writing", async () => {
    const { url, journal } = await freshJournal();
    const answered = randomBytes(SIGNATURE_BYTES);
    await journal.append(answered);
    // At least one more block follows, the one the cut falls in.
    await sleep(1_500);
    docker("kill", container!);
    await journal.close();
    docker(
      "run",
      "--rm",
      "--volumes-from",
      container!,
      "valkey/valkey:9.2.1",
      "sh",
      "-c",
      'truncate -s -1000 "$(ls /data/appendonlydir/*.incr.aof | sort -V | tail -1)"',
    );
    docker("start", container!);
    await untilLoaded();
    const reopened = await openJournal(url);
    try {
      expect(heldRecords(reopened)).toContainEqual(answered);
      await expect(reopened.append(randomBytes(100))).resolves.toEqual(expect.any(Number));
    } finally {
      await reopened.close();
    }
  });

  it("leaves a deleted slot in none of Valkey's live files once the deletion is answered", async () => {
    const { url, journal } = await freshJournal();
    const marker = Buffer.from(randomBytes(32).toString("hex"));
    await journal.append(marker);
    await journal.close();
    expect(liveFiles().includes(marker)).toBe(true);
    const reopened = await openJournal(url);
    const [slotNo] = [...reopened.held].find(([, records]) => records.some((record) => marker.equals(record)))!;
    await reopened.deleteSlots([slotNo]);
    await reopened.close();
    expect(liveFiles().includes(marker)).toBe(false);
    const afterwards = await openJournal(url);
    await afterwards.close();
    expect(heldRecords(afterwards)).not.toContainEqual(marker);
  });

  it.each([false, true])("retries a failed rewrite with no further deletions (reopen: %s)", async (reopen) => {
    const { url, allow } = await restrictedJournal("bgrewriteaof");
    const removed = Buffer.from(randomBytes(32).toString("hex"));
    const retained = Buffer.from(randomBytes(32).toString("hex"));
    let slot = 1;
    let journal = await openJournal(url, () => slot);
    try {
      await expect(journal.append(removed)).resolves.toBe(1);
      slot = 2;
      await expect(journal.append(retained)).resolves.toBe(2);
      await expect(journal.deleteSlots([1])).rejects.toThrow("bgrewriteaof");
      expect(journal.slots).toEqual([2]);
      expect(liveFiles().includes(removed)).toBe(true);

      await allow();
      if (reopen) {
        await journal.close();
        journal = await openJournal(url, () => slot);
      }
      await journal.deleteSlots([]);
      expect(liveFiles().includes(removed)).toBe(false);

      await journal.close();
      journal = await openJournal(url, () => slot);
      expect(heldRecords(journal)).toContainEqual(retained);
    } finally {
      await journal.close();
    }
  });

  it("releases a maintenance call if Valkey replies but its rewrite does not finish", async () => {
    const { journal } = await freshJournal();
    const record = Buffer.from(randomBytes(32).toString("hex"));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    try {
      const slot = await journal.append(record);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
        timeout(milliseconds === 60_000 ? 50 : milliseconds),
      );
      vi.spyOn(Valkey.prototype, "info").mockResolvedValue("aof_rewrite_in_progress:1\r\n" as never);
      await expect(journal.deleteSlots([slot])).rejects.toThrow("did not finish in time");
      vi.restoreAllMocks();
      expect(liveFiles().includes(record)).toBe(true);
      await journal.deleteSlots([]);
      expect(liveFiles().includes(record)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await journal.close();
    }
  });

  it("preserves a slot when deletion was interrupted and main no longer authorizes it on restart", async () => {
    const { url, allow } = await restrictedJournal("del");
    const record = randomBytes(100);
    const journal = await openJournal(url);
    try {
      const slot = await journal.append(record);
      await expect(journal.deleteSlots([slot])).rejects.toThrow("del");
    } finally {
      await journal.close();
    }

    await allow();
    const reopened = await openJournal(url);
    try {
      await reopened.deleteSlots([]);
    } finally {
      await reopened.close();
    }
    const afterwards = await openJournal(url);
    try {
      expect(heldRecords(afterwards)).toContainEqual(record);
    } finally {
      await afterwards.close();
    }
  });
});
