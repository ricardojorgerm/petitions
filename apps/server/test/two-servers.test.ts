// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Two server processes over one main database, each a scratch node, as two replicas run them: every signature is counted
 * once, the scheduler runs in one of them at a time, and both serve the same count.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { schedulerTick } from "@petitions/core";
import { prepareSignature, publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals } from "@petitions/test-helpers/integration/scratch";
import { startLinkedServers } from "./linked-servers.ts";

it.skipIf(!hasScratchJournals)(
  "two servers on one database count each signature once, run the scheduler one at a time and serve one count",
  async () => {
    const h = await createHarness();
    let linked: Awaited<ReturnType<typeof startLinkedServers>> | undefined;
    try {
      const author = await registerMember(h);
      const signers = [await registerMember(h), await registerMember(h)];
      await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "two-servers-" + randomUUID().slice(0, 8) });
      await h.closeSlot();

      // Two processes: their own pools on main and their own scratch nodes, started together.
      linked = await startLinkedServers(h, 2);
      await linked.settle();
      const replicas = linked.servers;
      // Each published before serving, as start-up does; the second finds nothing new.
      for (const replica of replicas) await replica.split.publish(replica.context);

      // One signature through each server.
      for (const [index, replica] of replicas.entries()) {
        const { body } = await prepareSignature(h, signers[index]!, petition, { fullName: `Signer ${index}` });
        const response = await linked.submit(replica, body);
        expect(response.status, await response.clone().text()).toBe(200);
      }
      const before = await h.database.countSubmissions(petition.petitionId);

      // Both run the scheduler at once once the slot has closed: one runs it, the other finds it taken.
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      const ticks = await Promise.all(replicas.map((replica) => schedulerTick(replica.context)));
      expect(ticks.filter((tick) => tick !== undefined)).toHaveLength(1);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 2);

      // The other publishes next, and nothing is counted twice.
      const idle = replicas[ticks.findIndex((tick) => tick === undefined)]!;
      expect(await schedulerTick(idle.context)).toBeDefined();
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 2);

      // Both serve the same count from their own public projection.
      const counts = await Promise.all(
        replicas.map(async (replica) => {
          const page = await (await fetch(`${replica.origin}/${petition.slug}`)).text();
          return /data-count="(\d+)"/.exec(page)?.[1];
        }),
      );
      expect(counts[0]).toBeDefined();
      expect(counts).toEqual([counts[0], counts[0]]);
    } finally {
      await linked?.close();
      await h.close();
    }
  },
  120_000,
);
