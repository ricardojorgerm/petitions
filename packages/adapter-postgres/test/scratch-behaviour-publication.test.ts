// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What signers and the public log can rely on from publication, whichever scratch node holds a signature. */
import { expect, it } from "vitest";
import {
  CLEAN_UP_LOST,
  hasScratchStores,
  MAIN_BROKEN,
  operationOn,
  withScratchStores,
} from "@petitions/test-helpers/integration/scratch-stores";

it.skipIf(!hasScratchStores(3))(
  "publishes each acknowledged signature once, in hash order, whichever store accepted it",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1);
    await stores.place(9, 2);
    const signatures = [
      await stores.sign("On store 0", 3),
      await stores.sign("On store 1", 5),
      await stores.sign("On store 2", 9),
      await stores.sign("On store 0 again", 12),
    ];
    const hashOrder = signatures.map(({ logged }) => logged).sort();
    // Accepted in the reverse of the order the log must list them in.
    const arrival = [...signatures].sort((a, b) => b.logged.localeCompare(a.logged));
    for (const signature of arrival) expect(await stores.submit(signature)).toBe("ok");

    expect(await stores.publish()).toBe("published");

    expect(await stores.published()).toBe(4);
    expect(await stores.logOrder()).toEqual(hashOrder);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(4);
    expect(await stores.logOrder()).toEqual(hashOrder);
  },
);

it.skipIf(!hasScratchStores(2))(
  "imports nothing twice when the publisher dies between main's commit and the stores' clean-up",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(5, 1);
    const signatures = [await stores.sign("On store 1", 5), await stores.sign("On store 0", 3)];
    for (const signature of signatures) expect(await stores.submit(signature)).toBe("ok");
    stores.loseNextCleanUp();

    await expect(stores.publish()).rejects.toThrow(CLEAN_UP_LOST);

    expect(await stores.published()).toBe(2);
    expect([...(await stores.holds(0)), ...(await stores.holds(1))]).toHaveLength(2);
    for (const signature of signatures) expect(await stores.submit(signature)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
    expect(await stores.logOrder()).toHaveLength(2);
    expect([...(await stores.holds(0)), ...(await stores.holds(1))]).toEqual([]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "accepts a signature while publication prepares and publishes it once in the next slot, also after a copy takes over",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(5, 1, [0]);
    const closed = await stores.sign("In the closed slot", 5);
    const meanwhile = await stores.sign("While publication prepares", 5);
    expect(await stores.submit(closed)).toBe("ok");
    const answered = stores.whilePublicationPrepares(() => stores.submit(meanwhile));
    stores.loseNextCleanUp();

    await expect(stores.publish()).rejects.toThrow(CLEAN_UP_LOST);

    expect(await answered).toBe("ok");
    expect(await stores.published()).toBe(1);
    await stores.kill(1);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(60_000)).toBe(true);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
    expect(await stores.logOrder()).toHaveLength(2);
    expect(await stores.holds(0)).toEqual([]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "leaves the public clock and the waiting signatures where they were when a publication fails",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(5, 1);
    const signature = await stores.sign("Waiting", 5);
    expect(await stores.submit(signature)).toBe("ok");
    const clock = await stores.clock();
    const waiting = await stores.holds(1);
    expect(waiting).toHaveLength(1);
    const mend = await stores.breakMain();

    await expect(stores.publish()).rejects.toThrow(MAIN_BROKEN);

    expect(await stores.clock()).toEqual(clock);
    expect(await stores.published()).toBe(0);
    expect(await stores.holds(1)).toEqual(waiting);
    expect(await stores.submit(signature)).toBe("ok");
    await mend();
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
    expect((await stores.clock()).getTime()).toBeGreaterThan(clock.getTime());
  },
);

it.skipIf(!hasScratchStores(1))("answers busy from a full shard and keeps what the shard holds", async () => {
  const stores = await withScratchStores(1);
  const stored = operationOn(6, "stored");
  const overflow = operationOn(6, "overflow");
  expect(await stores.accept(stored)).toBe("accepted");

  expect(await stores.acceptWithRoom(overflow, 1)).toBe("busy");

  expect(await stores.holds(0)).toEqual(["stored"]);
  expect(await stores.knows(overflow)).toBe(false);
  expect(await stores.accept(stored)).toBe("duplicate");
});

it.skipIf(!hasScratchStores(2))(
  "holds the public clock while one shard's owner does not answer, and serves the other shards meanwhile",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(5, 1);
    const unanswered = await stores.sign("On the shard whose owner hangs", 5);
    const elsewhere = await stores.sign("On another shard", 9);
    const clock = await stores.clock();

    const release = await stores.hang(5);
    expect(await stores.submit(unanswered)).toBe("busy");
    expect(await stores.submit(elsewhere)).toBe("ok");
    expect(await stores.publish()).toBe("busy");
    expect(await stores.clock()).toEqual(clock);
    expect(await stores.published()).toBe(0);
    await release();

    expect(await stores.submit(unanswered)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(2))(
  "keeps taking signatures while the membership shard's owner does not answer, and holds the public clock",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(16, 1);
    const before = await stores.sign("Before the outage");
    const during = await stores.sign("During the outage");
    expect(await stores.submit(before)).toBe("ok");
    const clock = await stores.clock();

    const release = await stores.hang(16);
    expect(await stores.submit(during)).toBe("ok");
    expect(await stores.publish()).toBe("busy");
    expect(await stores.clock()).toEqual(clock);
    expect(await stores.published()).toBe(0);
    await release();

    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(3))(
  "moves the public clock past a shard that is only busy, and never past one whose store is ahead of main's registry",
  async () => {
    const stores = await withScratchStores(3, { config: { intake: { maxDeferredSlots: 2 } } });
    // On the other store: a node always answers a seal of its own shard from its memory.
    await stores.place(5, 1);
    await stores.place(3, 2);
    const signature = await stores.sign("Waiting", 5);
    expect(await stores.submit(signature)).toBe("ok");
    const before = await stores.clock();

    // Busy: the owner does not answer for the shard. The clock may go on, with nothing imported.
    const release = await stores.hang(5);
    expect(await stores.publish()).toBe("published");
    await release();
    const deferred = await stores.clock();
    expect(deferred.getTime()).toBeGreaterThan(before.getTime());
    expect(await stores.published()).toBe(0);

    // Fenced: main names an epoch the owner's store is already past, as when main comes back older. The clock
    // holds, though deferral is allowed.
    const older = await stores.backUpRegistry();
    expect(await stores.move(5, 0)).toBe("done");
    const current = await stores.backUpRegistry();
    await stores.restoreRegistry(older);
    expect(await stores.publish()).toBe("fenced");
    expect(await stores.clock()).toEqual(deferred);
    expect(await stores.published()).toBe(0);

    // Nor does it move when another shard, asked before the fenced one, is busy.
    const releaseOther = await stores.hang(3);
    expect(await stores.publish()).toBe("fenced");
    await releaseOther();
    expect(await stores.clock()).toEqual(deferred);

    await stores.restoreRegistry(current);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
  },
);
