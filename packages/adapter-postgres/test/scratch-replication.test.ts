// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What an owner's holders do with its copies: refuse a deposed owner, and forget what main has imported. */
import { expect, it } from "vitest";
import { activeShards } from "../src/scratch/layout.ts";
import { hasScratchStores, operationOn, withScratchStores } from "@petitions/test-helpers/integration/scratch-stores";

it.skipIf(!hasScratchStores(3))(
  "refuses what an owner writes when it returns after its shard was taken over",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    const acknowledged = operationOn(5, "acknowledged");
    expect(await stores.accept(acknowledged)).toBe("accepted");
    const returning = await stores.writerAsOfNow();
    await stores.kill(1);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(30_000)).toBe(true);

    await stores.revive(1);
    const late = operationOn(5, "late");
    // It still takes the write itself; its former holders, now another owner's, refuse the copy.
    await expect.poll(() => returning.accept(late), { timeout: 20_000, interval: 500 }).toBe("fenced");

    expect(await stores.knows(late)).toBe(false);
    expect(await stores.accept(acknowledged)).toBe("duplicate");
  },
);

it.skipIf(!hasScratchStores(3))("empties a holder's copy of what main has imported", async () => {
  const stores = await withScratchStores(3);
  await stores.place(5, 1, [0, 2]);
  expect(await stores.submit(await stores.sign("Copied, then published", 5))).toBe("ok");
  await stores.maintain();
  expect(await stores.holds(2)).toHaveLength(1);

  expect(await stores.publish()).toBe("published");
  await stores.maintain();

  expect(await stores.published()).toBe(1);
  expect(await stores.holds(0)).toEqual([]);
  expect(await stores.holds(2)).toEqual([]);
});

it.skipIf(!hasScratchStores(2))(
  "keeps a holder listed when the owner fills the shard while the holder still holds what main has imported",
  async () => {
    const stores = await withScratchStores(2, { budgetBytes: activeShards.length * 8_000 });
    await stores.place(5, 0, [1]);
    expect(await stores.submit(await stores.sign("Imported", 5))).toBe("ok");
    expect(await stores.publish()).toBe("published");

    const accepted: string[] = [];
    for (let index = 0; index < 50; index++) {
      const id = `filler-${index}`;
      if ((await stores.accept(operationOn(5, id))) !== "accepted") break;
      accepted.push(id);
    }

    expect(accepted.length).toBeGreaterThan(1);
    expect(await stores.storesOf(5)).toEqual([0, 1]);
    expect(await stores.holds(1)).toEqual(expect.arrayContaining(accepted));
  },
);
