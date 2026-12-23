// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What holds when a node's journal is slow, fails or is lost, and what the journal keeps until main has it. */
import { expect, it } from "vitest";
import {
  hasScratchStores,
  MAIN_BROKEN,
  operationOn,
  withScratchStores,
} from "@petitions/test-helpers/integration/scratch-stores";

/** The list written to now is kept: a slot's goes once a tick has opened the next slot's list. */
const expectListDeleted = (stores: Awaited<ReturnType<typeof withScratchStores>>, slot: number | undefined) =>
  expect
    .poll(
      async () => {
        await stores.maintain();
        return stores.journalSlots(0);
      },
      { timeout: 5_000 },
    )
    .not.toContain(slot);

it.skipIf(!hasScratchStores(1))(
  "spends one ticket once when two requests race for it, and still knows the winner after a restart",
  async () => {
    const stores = await withScratchStores(1);
    const ticket = operationOn(5, "first");
    const rival = { ...operationOn(5, "second"), ticketHash: ticket.ticketHash };

    const answers = await Promise.all([stores.accept(ticket), stores.accept(rival)]);

    expect([...answers].sort()).toEqual(["accepted", "spent"]);
    const winner = answers[0] === "accepted" ? ticket : rival;
    expect(await stores.restart()).toBe("ready");
    expect(await stores.knows(winner)).toBe(true);
    expect(await stores.accept(winner)).toBe("duplicate");
    expect(await stores.holds(0)).toEqual([winner.id]);
  },
);

it.skipIf(!hasScratchStores(1))(
  "answers busy while the journal is slower than a signer waits, and takes the same request once it has synced",
  async () => {
    const stores = await withScratchStores(1);
    const signature = await stores.sign("While the journal is slow", 5);

    const release = await stores.hang(5);
    expect(await stores.submit(signature)).toBe("busy");
    expect(await stores.ready()).toBe(true);
    await release();

    expect(await stores.submit(signature)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
  },
);

it.skipIf(!hasScratchStores(1))(
  "stops serving when its journal stays silent and recovers its accepted signatures on restart",
  async () => {
    const stores = await withScratchStores(1);
    const signature = await stores.sign("Before the journal went silent", 5);
    expect(await stores.submit(signature)).toBe("ok");

    stores.silence(0);
    try {
      await expect.poll(() => stores.ready(), { timeout: 25_000 }).toBe(false);
    } finally {
      await stores.revive(0);
    }

    expect(await stores.ready()).toBe(true);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
  },
);

it.skipIf(!hasScratchStores(1))(
  "stops serving and says it is not ready once its journal fails, and serves again when restarted on it",
  async () => {
    const stores = await withScratchStores(1);
    const before = await stores.sign("Before the failure", 5);
    expect(await stores.submit(before)).toBe("ok");
    const during = await stores.sign("While the journal is down", 9);

    await stores.kill(0);
    expect(await stores.ready()).toBe(false);
    expect(await stores.submit(during)).toBe("busy");

    await stores.revive(0);
    expect(await stores.ready()).toBe(true);
    expect(await stores.submit(during)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(3))(
  "gives a node that lost its journal whole the copies it should hold again, as a new node",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [2]);
    expect(await stores.accept(operationOn(5, "held"))).toBe("accepted");
    expect(await stores.holds(2)).toEqual(["held"]);

    await stores.loseJournal(2);
    expect(await stores.holds(2)).toEqual([]);
    await stores.maintain();

    expect(await stores.holds(2)).toEqual(["held"]);
    expect(await stores.storesOf(5)).toEqual([1, 2]);
    expect(await stores.accept(operationOn(5, "held"))).toBe("duplicate");
  },
);

it.skipIf(!hasScratchStores(1))(
  "keeps a slot's journal list until main has committed what it holds, and then deletes it",
  async () => {
    const stores = await withScratchStores(1);
    const signature = await stores.sign("In the journal", 5);
    expect(await stores.submit(signature)).toBe("ok");
    // The newest list: a slow run may still have older ones, already imported.
    const slot = (await stores.journalSlots(0)).at(-1);

    const heal = await stores.breakMain();
    await expect(stores.publish()).rejects.toThrow(MAIN_BROKEN);
    await stores.maintain();
    expect(await stores.journalSlots(0)).toContain(slot);
    await heal();

    expect(await stores.publish()).toBe("published");
    await expectListDeleted(stores, slot);
    expect(await stores.published()).toBe(1);
  },
);

it.skipIf(!hasScratchStores(1))("still deletes a slot's journal list once the slots are made longer", async () => {
  const stores = await withScratchStores(1);
  const { changeSettings, clock, context } = stores.harness;
  expect(await stores.submit(await stores.sign("Before the change", 5))).toBe("ok");
  expect(await stores.publish()).toBe("published");

  const longer = 2 * context.settings().slotMinutes;
  changeSettings({ slotMinutes: longer });
  const slot = (await stores.journalSlots(0)).at(-1);
  clock.advanceMinutes(2 * longer);
  await expectListDeleted(stores, slot);
  expect(context.settings().slotMinutes).toBe(longer);
});

it.skipIf(!hasScratchStores(1))(
  "starts again with a nearly full shard while its journal still holds what main has imported",
  async () => {
    const stores = await withScratchStores(1);
    expect(await stores.submit(await stores.sign("Imported", 5))).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.submit(await stores.sign("Pending", 5))).toBe("ok");

    // Restarted with no room beside what is pending: what main has imported, read back from the journal, does not count.
    expect(await stores.acceptWithRoom(operationOn(9, "after"), 1)).toBe("accepted");

    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);
