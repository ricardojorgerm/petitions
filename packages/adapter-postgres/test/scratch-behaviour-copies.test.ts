// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What holds for a shard kept on several stores: its copies, the loss of a store, and main restored from a backup. */
import { expect, it } from "vitest";
import {
  hasScratchStores,
  MAIN_BROKEN,
  operationOn,
  withScratchStores,
} from "@petitions/test-helpers/integration/scratch-stores";

it.skipIf(!hasScratchStores(3))(
  "keeps accepting while a holder is away, and the holder catches up when it returns",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    const before = operationOn(5, "before");
    const during = operationOn(5, "during");
    expect(await stores.accept(before)).toBe("accepted");
    await stores.maintain();
    expect(await stores.holds(2)).toEqual(["before"]);

    await stores.kill(2);
    expect(await stores.accept(during)).toBe("accepted");
    expect(await stores.accept(during)).toBe("duplicate");

    await stores.revive(2);
    await stores.maintain();
    expect(await stores.holds(2)).toEqual(["before", "during"]);
    expect(await stores.holds(0)).toEqual(["before", "during"]);
  },
);

it.skipIf(!hasScratchStores(3))("never lets an older image that arrives late replace a newer copy", async () => {
  const stores = await withScratchStores(3);
  await stores.place(5, 1, [0, 2]);
  expect(await stores.accept(operationOn(5, "older"))).toBe("accepted");
  await stores.maintain();
  const deliverOlderImage = await stores.copyLate(5);
  expect(await stores.accept(operationOn(5, "newer"))).toBe("accepted");
  await stores.maintain();
  expect(await stores.holds(0)).toEqual(["newer", "older"]);
  expect(await stores.holds(2)).toEqual(["newer", "older"]);

  await deliverOlderImage();

  expect(await stores.holds(0)).toEqual(["newer", "older"]);
  expect(await stores.holds(2)).toEqual(["newer", "older"]);
  expect(await stores.accept(operationOn(5, "newer"))).toBe("duplicate");
});

it.skipIf(!hasScratchStores(3))(
  "accepts with the copies left when holders are silent, and refuses a deposed owner's write when one holder says so",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    expect(await stores.accept(operationOn(5, "acknowledged"))).toBe("accepted");

    // Silence alone costs the shard its copies, never the signer an answer: the holders are listed again by upkeep.
    stores.silence(0);
    stores.silence(2);
    expect(await stores.accept(operationOn(5, "while-silent"))).toBe("accepted");
    await stores.revive(0);
    await stores.revive(2);
    await stores.maintain();
    expect(await stores.holds(2)).toEqual(["acknowledged", "while-silent"]);

    // "You are deposed" from one holder is final, though the other never answers.
    const toTheOldOwner = await stores.writerAsOfNow();
    await stores.depose(5, 0);
    stores.silence(2);
    expect(await toTheOldOwner.accept(operationOn(5, "after-deposed"))).toBe("fenced");
  },
);

it.skipIf(!hasScratchStores(3))(
  "takes a shard over from its copies once the owner has been unreachable for the whole grace period",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    const acknowledged = await stores.sign("Before the loss", 5);
    expect(await stores.submit(acknowledged)).toBe("ok");

    await stores.kill(1);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(29_999)).toBe(false);
    // The owner answers again: the time it was away is forgotten.
    await stores.revive(1);
    expect(await stores.watch(29_999)).toBe(false);
    await stores.kill(1);
    expect(await stores.watch(30_000)).toBe(false);
    expect(await stores.watch(59_999)).toBe(false);
    expect(await stores.ownerOf(5)).toBe(1);

    expect(await stores.watch(60_000)).toBe(true);

    expect(await stores.ownerOf(5)).not.toBe(1);
    expect(await stores.watch(90_000)).toBe(false);
    expect(await stores.submit(acknowledged)).toBe("ok");
    const after = await stores.sign("After the takeover", 5);
    expect(await stores.submit(after)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(3))(
  "sees that main is older than the stores from one copy alone, and not while an owner is only changing",
  async () => {
    const stores = await withScratchStores(3);
    const atTheStart = await stores.backUpRegistry();
    await stores.place(3, 1);
    const afterTheFirstMove = await stores.backUpRegistry();

    // A change of owner under way puts a store ahead of main for a moment: that is not a restored main.
    expect(await stores.move(3, 0, { stopAfter: 2 })).toBe("stopped");
    expect(await stores.mainIsBehind([0, 1, 2])).toBe(false);
    expect(await stores.move(3, 0)).toBe("done");
    // Store 2 never owned the shard: it only holds a copy of it.
    await stores.place(3, 0, [1, 2]);
    const current = await stores.backUpRegistry();
    expect(await stores.mainIsBehind([0, 1, 2])).toBe(false);
    expect(await stores.restart()).toBe("ready");

    for (const older of [afterTheFirstMove, atTheStart]) {
      await stores.restoreRegistry(older);
      expect(await stores.mainIsBehind([2])).toBe(true);
      expect(await stores.restart()).toBe("main-behind");
    }

    await stores.restoreRegistry(current);
    expect(await stores.mainIsBehind([0, 1, 2])).toBe(false);
    expect(await stores.restart()).toBe("ready");
    expect(await stores.ready()).toBe(true);
  },
);

it.skipIf(!hasScratchStores(3))("keeps on every shard the number of copies the operator asked for", async () => {
  const stores = await withScratchStores(3, { copies: 3 });
  expect(await stores.copiesOf(5)).toBe(1);

  await stores.maintain();

  for (const shard of [0, 5, 16, 17]) expect(await stores.copiesOf(shard)).toBe(3);
  expect(await stores.accept(operationOn(5, "copied"))).toBe("accepted");
  expect(await stores.holds(1)).toEqual(["copied"]);
  expect(await stores.holds(2)).toEqual(["copied"]);
});

it.skipIf(!hasScratchStores(2))(
  "accepts with as many copies as there are stores when more were asked for",
  async () => {
    const stores = await withScratchStores(2, { copies: 3 });

    await stores.maintain();

    expect(await stores.copiesOf(5)).toBe(2);
    expect(await stores.accept(operationOn(5, "copied"))).toBe("accepted");
    expect(await stores.holds(1)).toEqual(["copied"]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "loses nothing when a store with two copies of everything is lost: the other copy takes each shard over",
  async () => {
    const stores = await withScratchStores(2, { copies: 2 });
    await stores.maintain();
    const acknowledged = await stores.sign("Before the loss", 5);
    expect(await stores.submit(acknowledged)).toBe("ok");

    await stores.kill(0);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(30_000)).toBe(true);

    for (const shard of [0, 5, 16, 17]) expect(await stores.ownerOf(shard)).toBe(1);
    expect(await stores.submit(acknowledged)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
  },
);

it.skipIf(!hasScratchStores(3))(
  "lets two nodes that step at the same moment each take over its own shard from the lost owner",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(4, 2, [0]);
    await stores.place(5, 2, [1]);
    await stores.maintain();
    const acknowledged = [await stores.sign("On the first holder", 4), await stores.sign("On the second holder", 5)];
    for (const signature of acknowledged) expect(await stores.submit(signature)).toBe("ok");

    await stores.kill(2);
    expect(await stores.watchTogether(0)).toBe(false);
    expect(await stores.watchTogether(30_000)).toBe(true);

    // One step was enough for both: neither waited for the other's.
    expect(await stores.ownerOf(4)).toBe(0);
    expect(await stores.ownerOf(5)).toBe(1);
    for (const signature of acknowledged) expect(await stores.submit(signature)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(3))(
  "publishes once what the owner had sealed when it was lost before main committed",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    const sealed = await stores.sign("Sealed, not yet in main", 5);
    expect(await stores.submit(sealed)).toBe("ok");
    const mend = await stores.breakMain();
    await expect(stores.publish()).rejects.toThrow(MAIN_BROKEN);
    await mend();

    await stores.kill(1);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(30_000)).toBe(true);

    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.published()).toBe(1);
    }
  },
);

it.skipIf(!hasScratchStores(3))(
  "publishes each signature once from shards that different stores own, each holding the other's copy",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    await stores.place(9, 2, [1, 0]);
    const signatures = [await stores.sign("Owned by store 1", 5), await stores.sign("Owned by store 2", 9)];
    for (const signature of signatures) expect(await stores.submit(signature)).toBe("ok");

    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.published()).toBe(2);
    }
  },
);

it.skipIf(!hasScratchStores(3))(
  "lets one of two holders take a shard over, and none that was dropped from the list",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    expect(await stores.accept(operationOn(5, "acknowledged"))).toBe("accepted");

    const winners = await stores.raceToTakeOver(5, [0, 2]);

    expect(winners).toHaveLength(1);
    expect(await stores.ownerOf(5)).toBe(winners[0]);
    // The old owner is listed for nothing now: it cannot take the shard back.
    await expect(stores.depose(5, 1)).rejects.toThrow("not a holder");
    expect(await stores.ownerOf(5)).toBe(winners[0]);
  },
);

it.skipIf(!hasScratchStores(3))(
  "tells the operator of a copy that disagrees with its owner, and does not call it busy",
  async () => {
    const stores = await withScratchStores(3);
    await stores.place(5, 1, [0, 2]);
    // Signed first: the petition it signs is published before the stores hold what main could not take.
    const signature = await stores.sign("After the disagreement", 5);
    const held = operationOn(5, "held");
    expect(await stores.accept(held)).toBe("accepted");
    expect(stores.alerts()).toEqual([]);

    await stores.corruptCopy(5, 2);

    expect(await stores.knows(held)).toBe("disagrees");
    expect(stores.alerts()).toEqual([expect.stringContaining("shard 5")]);
    expect(await stores.submit(signature)).toBe("busy");
  },
);
