// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a takeover keeps on the two shards that hold no signatures: membership changes and withdrawals. */
import { expect, it } from "vitest";
import {
  hasScratchStores,
  withScratchStores,
  type ScratchStores,
} from "@petitions/test-helpers/integration/scratch-stores";

/** The shard goes to store 1 with copies, `acknowledge` runs, store 1 is lost and the shard is taken over. */
async function takenOverAfter(shard: number, acknowledge: (stores: ScratchStores) => Promise<void>) {
  const stores = await withScratchStores(3);
  expect(await stores.submit(await stores.sign("A signature of the test's signer"))).toBe("ok");
  await stores.place(shard, 1, [0, 2]);
  await acknowledge(stores);
  await stores.kill(1);
  expect(await stores.watch(0)).toBe(false);
  expect(await stores.watch(30_000)).toBe(true);
  return stores;
}

it.skipIf(!hasScratchStores(3))(
  "publishes once a withdrawal acknowledged before the withdrawal shard's owner was lost",
  async () => {
    const stores = await takenOverAfter(17, async (stores) => {
      expect(await stores.withdraw()).toBe("ok");
    });

    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.withdrawals()).toBe(1);
    }
  },
);

it.skipIf(!hasScratchStores(3))(
  "publishes once a move to a new group generation acknowledged before the membership shard's owner was lost",
  async () => {
    const stores = await takenOverAfter(16, async (stores) => {
      expect(await stores.moveToNewGeneration()).toBe("ok");
    });

    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.inNewGeneration()).toBe(true);
      expect(await stores.published()).toBe(1);
    }
  },
);
