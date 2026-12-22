// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What an operator can do when main comes back older than the stores: make it follow them, or give them up. */
import { expect, it } from "vitest";
import { hasScratchStores, withScratchStores } from "@petitions/test-helpers/integration/scratch-stores";

it.skipIf(!hasScratchStores(3))(
  "repairs a restored main so that it follows the stores, and publishes what they had acknowledged",
  async () => {
    const stores = await withScratchStores(3);
    const atTheStart = await stores.backUpRegistry();
    await stores.place(5, 1, [0, 2]);
    const acknowledged = await stores.sign("Before the restore", 5);
    expect(await stores.submit(acknowledged)).toBe("ok");
    await stores.restoreRegistry(atTheStart);
    expect(await stores.restart()).toBe("main-behind");

    expect(await stores.repair()).toEqual([5]);

    expect(await stores.restart()).toBe("ready");
    expect(await stores.submit(acknowledged)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
    // Main is no longer behind: a second repair finds nothing to change.
    expect(await stores.repair()).toEqual([]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "gives the stores up on the operator's word: the unpublished is lost and main goes on from its checkpoint",
  async () => {
    const stores = await withScratchStores(2);
    await stores.place(5, 1);
    expect(await stores.submit(await stores.sign("Published before", 5))).toBe("ok");
    expect(await stores.publish()).toBe("published");
    const unpublished = await stores.sign("Acknowledged, never published", 5);
    expect(await stores.submit(unpublished)).toBe("ok");
    const clock = await stores.clock();

    expect(await stores.discard()).toBe(1);

    expect(await stores.restart()).toBe("ready");
    expect(await stores.holds(0)).toEqual([]);
    expect(await stores.holds(1)).toEqual([]);
    expect(await stores.clock()).toEqual(clock);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
    // What was lost can be sent again: its ticket was never spent in main.
    expect(await stores.submit(unpublished)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);
