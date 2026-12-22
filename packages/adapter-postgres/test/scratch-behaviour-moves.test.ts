// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What holds while a shard changes owner: by a move, by a drain, and through a command killed at any step. */
import { expect, it } from "vitest";
import type { IntakeOperation } from "@petitions/core";
import { hasScratchStores, operationOn, withScratchStores } from "@petitions/test-helpers/integration/scratch-stores";

it.skipIf(!hasScratchStores(2))("loses nothing when a shard moves, and serves every shard meanwhile", async () => {
  const stores = await withScratchStores(2);
  const moved = await stores.sign("On the moved shard", 5);
  const elsewhere = await stores.sign("On another shard", 9);
  expect(await stores.submit(moved)).toBe("ok");
  const clock = await stores.clock();

  expect(await stores.move(5, 1, { stopAfter: 2 })).toBe("stopped");

  // Half-way: every signer is answered, the moved shard's too, and the public clock goes on.
  expect(await stores.submit(moved)).toBe("ok");
  expect(await stores.submit(elsewhere)).toBe("ok");
  expect(await stores.publish()).toBe("published");
  expect((await stores.clock()).getTime()).toBeGreaterThan(clock.getTime());
  expect(await stores.published()).toBe(2);

  expect(await stores.move(5, 1)).toBe("done");

  expect(await stores.ownerOf(5)).toBe(1);
  expect(await stores.submit(moved)).toBe("ok");
  expect(await stores.publish()).toBe("published");
  expect(await stores.published()).toBe(2);
  expect(await stores.logOrder()).toHaveLength(2);
});

it.skipIf(!hasScratchStores(2))(
  "refuses every write to a deposed owner's store, and keeps each write it acknowledged before",
  async () => {
    const stores = await withScratchStores(2);
    const first = operationOn(6, "first");
    expect(await stores.accept(first)).toBe("accepted");
    const oldOwner = await stores.writerAsOfNow();
    const racing = Array.from({ length: 8 }, (_, index) => operationOn(6, `racing-${index}`));

    const answers = racing.map((operation) => oldOwner.accept(operation));
    expect(await stores.move(6, 1)).toBe("done");

    // Each write that raced the move was acknowledged and moved with the shard, or was refused and is nowhere.
    for (const [index, operation] of racing.entries()) {
      const answer = await answers[index]!;
      expect(["accepted", "fenced"]).toContain(answer);
      expect(await stores.knows(operation)).toBe(answer === "accepted");
    }
    expect(await stores.accept(first)).toBe("duplicate");
    expect(await stores.accept({ ...first, id: "same-ticket-again" })).toBe("spent");
    const late = operationOn(6, "late");
    expect(await oldOwner.accept(late)).toBe("fenced");
    expect(await oldOwner.knows(first)).toBe("fenced");
    expect(await stores.knows(late)).toBe(false);
  },
);

it.skipIf(!hasScratchStores(2))(
  "empties a store's copy of a shard that moved away only once main has imported what is in it",
  async () => {
    const stores = await withScratchStores(2);
    const waiting = await stores.sign("Waiting for publication", 5);
    expect(await stores.submit(waiting)).toBe("ok");
    const oldOwner = await stores.writerAsOfNow();

    // A move killed half-way is finished by the nodes' next step, which still leaves the old copy.
    expect(await stores.move(5, 1, { stopAfter: 2 })).toBe("stopped");
    await stores.maintain();
    expect(await stores.holds(0)).toHaveLength(1);
    expect(await stores.move(5, 1)).toBe("done");

    // Moved, and not in main yet: the old store's copy stays.
    await stores.maintain();
    expect(await stores.holds(0)).toHaveLength(1);
    expect(await stores.holds(1)).toHaveLength(1);

    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(1);
    await stores.maintain();
    expect(await stores.holds(0)).toEqual([]);
    // Emptied is not released: the old store still refuses the shard's writes.
    expect(await oldOwner.accept(operationOn(5, "late"))).toBe("fenced");

    // The store serving the shard is never emptied by upkeep, also after the shard moves back.
    const later = await stores.sign("After the move", 5);
    expect(await stores.submit(later)).toBe("ok");
    await stores.maintain();
    expect(await stores.holds(1)).toHaveLength(1);
    expect(await stores.move(5, 0)).toBe("done");
    await stores.maintain();
    expect(await stores.holds(0)).toHaveLength(1);
    expect(await stores.submit(later)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(2);
    await stores.maintain();
    expect(await stores.holds(1)).toEqual([]);
  },
);

it.skipIf(!hasScratchStores(2))(
  "takes a signature after every step of a shard's change of owner, without a wait",
  async () => {
    const stores = await withScratchStores(2);
    const taken: IntakeOperation[] = [];
    let moved = false;
    while (!moved) {
      moved = (await stores.move(4, 1, { stopAfter: 1 })) === "done";
      // A request reads the shard's owner when it arrives: no step leaves it refused, or the node not ready.
      const operation = operationOn(4, `after-step-${taken.length}`);
      expect(await stores.accept(operation)).toBe("accepted");
      expect(await stores.ready()).toBe(true);
      taken.push(operation);
      expect(taken.length).toBeLessThan(10);
    }

    expect(taken.length).toBeGreaterThanOrEqual(3);
    expect(await stores.ownerOf(4)).toBe(1);
    for (const operation of taken) expect(await stores.knows(operation)).toBe(true);
  },
);

it.skipIf(!hasScratchStores(2))("resumes a move killed after any of its steps, and loses nothing", async () => {
  const stores = await withScratchStores(2);
  let killed = 0;
  // One shard per step: the move of shard n is killed after its step n + 1, until a move has no such step.
  for (let shard = 0; shard < 16; shard++) {
    const acknowledged = operationOn(shard, `acknowledged-on-${shard}`);
    expect(await stores.accept(acknowledged)).toBe("accepted");
    const oldOwner = await stores.writerAsOfNow();
    if ((await stores.move(shard, 1, { stopAfter: shard + 1 })) === "done") break;
    killed++;

    expect(await stores.move(shard, 1)).toBe("done");

    expect(await stores.ownerOf(shard)).toBe(1);
    expect(await stores.accept(acknowledged)).toBe("duplicate");
    expect(await oldOwner.accept(operationOn(shard, `late-on-${shard}`))).toBe("fenced");
  }
  expect(killed).toBeGreaterThanOrEqual(3);
  expect(await stores.ready()).toBe(true);
});

it.skipIf(!hasScratchStores(3))(
  "resumes a drain killed after each of its steps, loses nothing, and leaves the drained store empty",
  async () => {
    const stores = await withScratchStores(3);
    const shards = [2, 5, 9];
    for (const shard of shards) await stores.place(shard, 1);
    const signatures = [];
    for (const shard of shards) signatures.push(await stores.sign(`On shard ${shard}`, shard));
    for (const signature of signatures) expect(await stores.submit(signature)).toBe("ok");

    let killed = 0;
    while ((await stores.drain(1, { stopAfter: 1 })) === "stopped") expect(++killed).toBeLessThan(10);

    expect(killed).toBeGreaterThanOrEqual(3);
    for (const shard of shards) expect(await stores.ownerOf(shard)).not.toBe(1);
    expect(await stores.isListed(1)).toBe(false);
    expect(await stores.ready()).toBe(true);
    for (const signature of signatures) expect(await stores.submit(signature)).toBe("ok");
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(3);
    await stores.maintain();
    expect(await stores.holds(1)).toEqual([]);
    expect(await stores.publish()).toBe("published");
    expect(await stores.published()).toBe(3);
  },
);
