// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What holds while nodes come and go: one joins, one leaves, one is lost and returns, and the copies asked for change. */
import { expect, it } from "vitest";
import {
  hasScratchStores,
  operationOn,
  type ScratchStores,
  type Signature,
  withScratchStores,
} from "@petitions/test-helpers/integration/scratch-stores";

const ALL_SHARDS = Array.from({ length: 18 }, (_, shard) => shard);

async function sign(stores: ScratchStores, count: number): Promise<Signature[]> {
  const signatures: Signature[] = [];
  for (let index = 0; index < count; index++) signatures.push(await stores.sign(`Signer ${index}`));
  return signatures;
}

/** Sends each signature until it is accepted, as a browser told `busy` does; fails on any other answer. */
async function submitUntilAccepted(stores: ScratchStores, signatures: readonly Signature[]): Promise<void> {
  for (const signature of signatures) {
    let answer = await stores.submit(signature);
    for (let retries = 0; answer === "busy" && retries < 20; retries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      answer = await stores.submit(signature);
    }
    expect(answer).toBe("ok");
  }
}

async function storesOfEveryShard(stores: ScratchStores): Promise<number[][]> {
  return Promise.all(ALL_SHARDS.map((shard) => stores.storesOf(shard)));
}

it.skipIf(!hasScratchStores(2))(
  "tells the operator of a node started with no address while other nodes are present, and gives it no shard",
  async () => {
    const stores = await withScratchStores(2, { nodes: 1, placement: "hashed" });

    await stores.start(1, { unreachable: true });
    await stores.maintain();

    expect(stores.alerts()).toContain("scratch-node-unreachable set SCRATCH_NODE_ADDRESS: other nodes are present");
    for (const [owner] of await storesOfEveryShard(stores)) expect(owner).toBe(0);
    expect(await stores.accept(operationOn(5, "served"))).toBe("accepted");
  },
);

it.skipIf(!hasScratchStores(3))(
  "gives a node that joins while signatures arrive its share of the shards, and loses or doubles nothing",
  async () => {
    const stores = await withScratchStores(3, { nodes: 2, copies: 2, placement: "hashed" });
    await stores.maintain();
    const signatures = await sign(stores, 6);
    await submitUntilAccepted(stores, signatures.slice(0, 3));

    await stores.start(2);
    await Promise.all([stores.maintain(), submitUntilAccepted(stores, signatures.slice(3))]);
    await stores.maintain();

    const placed = await storesOfEveryShard(stores);
    expect(placed.some(([owner]) => owner === 2)).toBe(true);
    for (const listed of placed) expect(listed).toHaveLength(2);
    // Every signature is still acknowledged where its shard is now, and published once.
    await submitUntilAccepted(stores, signatures);
    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.published()).toBe(6);
    }
    expect(await stores.logOrder()).toHaveLength(6);
  },
);

it.skipIf(!hasScratchStores(3))(
  "lets a node told to stop hand its shards over while signatures arrive: nothing is lost, and what it still holds is on the copies asked for elsewhere",
  async () => {
    const stores = await withScratchStores(3, { copies: 2, placement: "hashed" });
    await stores.maintain();
    const signatures = await sign(stores, 6);
    await submitUntilAccepted(stores, signatures.slice(0, 3));
    const leaving = await stores.ownerOf(signatures[0]!.shard);

    const [outcome] = await Promise.all([stores.stop(leaving), submitUntilAccepted(stores, signatures.slice(3))]);

    expect(outcome).toBe("left");
    expect(await stores.isListed(leaving)).toBe(false);
    for (const listed of await storesOfEveryShard(stores)) expect(listed).not.toContain(leaving);
    const others = [0, 1, 2].filter((store) => store !== leaving);
    const elsewhere = await Promise.all(others.map((store) => stores.holds(store)));
    for (const id of await stores.holds(leaving)) expect(elsewhere.filter((held) => held.includes(id))).toHaveLength(2);

    await submitUntilAccepted(stores, signatures);
    for (let round = 0; round < 2; round++) {
      expect(await stores.publish()).toBe("published");
      expect(await stores.published()).toBe(6);
    }
    // Started again, it joins again, and nothing main already has is left on it.
    await stores.start(leaving);
    await stores.maintain();
    expect(await stores.isListed(leaving)).toBe(true);
    expect(await stores.holds(leaving)).toEqual([]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "keeps a node that is told to stop until main has imported what too few other stores hold, tells the operator, and lets it go empty",
  async () => {
    const stores = await withScratchStores(2, { copies: 2, placement: "hashed" });
    await stores.maintain();
    const signatures = await sign(stores, 3);
    await submitUntilAccepted(stores, signatures);

    // One other store is fewer than the two copies asked for: the node waits.
    let outcome: string | undefined;
    const stopped = stores.stop(1).then((left) => (outcome = left));
    const toldToWait = () => stores.alerts().some((line) => line.startsWith("scratch-drain-waiting shards"));
    await expect.poll(toldToWait, { timeout: 20_000 }).toBe(true);
    expect(outcome).toBeUndefined();
    expect(await stores.isListed(1)).toBe(true);
    for (const [owner] of await storesOfEveryShard(stores)) expect(owner).toBe(0);

    await expect.poll(() => stores.ready(), { timeout: 20_000 }).toBe(true);
    expect(await stores.publish()).toBe("published");

    await stopped;
    expect(outcome).toBe("left");
    expect(await stores.isListed(1)).toBe(false);
    expect(await stores.holds(1)).toEqual([]);
    expect(await stores.published()).toBe(3);
  },
);

it.skipIf(!hasScratchStores(2))(
  "stops a node whose time to leave is up, which keeps what it holds and brings it back when started",
  async () => {
    const stores = await withScratchStores(2, { copies: 2, placement: "hashed" });
    await stores.maintain();
    const signatures = await sign(stores, 3);
    await submitUntilAccepted(stores, signatures);

    expect(await stores.stop(1, AbortSignal.timeout(2_000))).toBe("waiting");
    expect(await stores.isListed(1)).toBe(true);

    await stores.start(1);
    await stores.maintain();
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(3);
  },
);

it.skipIf(!hasScratchStores(1))(
  "lets the only node stop with its shards, which it serves again when started",
  async () => {
    const stores = await withScratchStores(1, { placement: "hashed" });
    const signature = await stores.sign("Before the restart");
    expect(await stores.submit(signature)).toBe("ok");

    expect(await stores.stop(0)).toBe("kept");

    expect(await stores.isListed(0)).toBe(true);
    expect(await stores.restart()).toBe("ready");
    expect(await stores.submit(signature)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
  },
);

it.skipIf(!hasScratchStores(2))(
  "takes the shards of a lost node over, and the node that returns ends with nothing stale and publishes nothing twice",
  async () => {
    const stores = await withScratchStores(2, { copies: 2, placement: "hashed" });
    await stores.maintain();
    const lost = 1;
    const survivor = 0;
    const owners = (await storesOfEveryShard(stores)).map(([owner]) => owner);
    const before = await stores.sign("Before the loss", owners.slice(0, 16).indexOf(lost));
    expect(await stores.submit(before)).toBe("ok");

    await stores.kill(lost);
    expect(await stores.watch(0)).toBe(false);
    expect(await stores.watch(30_000)).toBe(true);
    for (const [owner] of await storesOfEveryShard(stores)) expect(owner).toBe(survivor);
    const after = await stores.sign("After the takeover", before.shard);
    await submitUntilAccepted(stores, [before, after]);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);

    await stores.revive(lost);
    expect(await stores.holds(lost)).not.toEqual([]);
    await stores.maintain();

    expect(await stores.holds(lost)).toEqual([]);
    for (const listed of await storesOfEveryShard(stores)) expect(listed).toHaveLength(2);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
  },
);

it.skipIf(!hasScratchStores(3))(
  "tells the operator while fewer nodes exist than the copies asked for, and when a node that joins makes them up",
  async () => {
    const stores = await withScratchStores(3, { nodes: 2, copies: 3, placement: "hashed" });

    await stores.maintain();

    expect(await stores.copiesOf(5)).toBe(2);
    expect(stores.alerts().at(-1)).toMatch(
      /^scratch-copies-missing shards [0-9,]+ have 2 of 3 copies; 2 nodes are present$/,
    );

    await stores.start(2);
    await stores.maintain();

    for (const listed of await storesOfEveryShard(stores)) expect(listed).toHaveLength(3);
    expect(stores.alerts().at(-1)).toBe("scratch-copies-missing-cleared");
  },
);

it.skipIf(!hasScratchStores(3))("drops the holders no longer wanted when fewer copies are asked for", async () => {
  const stores = await withScratchStores(3, { copies: 3, placement: "hashed" });
  await stores.maintain();
  for (const listed of await storesOfEveryShard(stores)) expect(listed).toHaveLength(3);
  const signatures = await sign(stores, 2);
  await submitUntilAccepted(stores, signatures);

  await stores.askForCopies(2);
  await stores.maintain();

  for (const listed of await storesOfEveryShard(stores)) expect(listed).toHaveLength(2);
  await submitUntilAccepted(stores, signatures);
  expect(await stores.publish()).toBe("published");
  expect(await stores.published()).toBe(2);
  // A store dropped from a shard's list keeps nothing of it once main has it.
  await stores.maintain();
  for (const store of [0, 1, 2]) expect(await stores.holds(store)).toEqual([]);
});
