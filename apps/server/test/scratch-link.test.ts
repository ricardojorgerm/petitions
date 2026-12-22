// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The link between scratch nodes as servers run it: who is answered on it, and a signature that crosses it. */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { randomBytes } from "@petitions/crypto";
import { hmacSha256 } from "@petitions/crypto/primitives";
import { prepareSignature, publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals } from "@petitions/test-helpers/integration/scratch";
import { linkOverHttp, serveLink } from "../src/scratch/link.ts";
import { startLinkedServers, type LinkedServer } from "./linked-servers.ts";

/** A secret box whose MAC for the link is keyed by `key`. */
const boxOf = (key: Uint8Array) => ({ mac: (_context: string, body: Uint8Array) => hmacSha256(key, body) });

it("answers a call that carries this deployment's MAC, and no other", async () => {
  const [ours, theirs] = [randomBytes(32), randomBytes(32)];
  const answered: string[] = [];
  const link = serveLink({
    hostname: "127.0.0.1",
    port: 0,
    box: boxOf(ours),
    answer: async (call) => (answered.push(call), `answer to ${call}`),
  });
  try {
    await once(link, "listening");
    const address = `127.0.0.1:${(link.address() as AddressInfo).port}`;
    const never = new AbortController().signal;
    const send = (key: Uint8Array) => linkOverHttp(boxOf(key))(address);

    expect(await send(ours)("a call", never)).toBe("answer to a call");
    await expect(send(theirs)("a forged call", never)).rejects.toThrow("did not answer");
    expect((await fetch(`http://${address}/`, { method: "POST", body: "a call with no MAC" })).status).toBe(401);
    expect(answered).toEqual(["a call"]);
  } finally {
    link.close();
  }
});

it.skipIf(!hasScratchJournals)(
  "takes at one server a signature whose shard another server's store owns, and publishes it once",
  async () => {
    const h = await createHarness();
    const linked = await startLinkedServers(h, 2);
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "linked-" + randomUUID().slice(0, 8) });
      await h.closeSlot();
      const [entry, other] = linked.servers as [LinkedServer, LinkedServer];
      await entry.split.publish(entry.context);
      // Both nodes are present: each now owns the shards placement gives it.
      await linked.settle();
      const before = await h.database.countSubmissions(petition.petitionId);
      /** How many bytes a server's own node holds, over all its shards. */
      const stored = async ({ split }: LinkedServer) => {
        let bytes = 0;
        for (let shard = 0; shard < 18; shard++) bytes += split.node.shards.shard(shard).bytes;
        return bytes;
      };
      const empty = [await stored(entry), await stored(other)];

      const fields = { fullName: "Signer at another node's shard" };
      const owned = await linked.ticketsOwnedBy(other);
      const signature = await prepareSignature(h, signer, petition, fields, undefined, owned);
      expect((await linked.submit(entry, signature.body)).status).toBe(200);

      // Only the owner's node holds it, and the exact retry is known at whichever server it reaches.
      expect(await stored(entry)).toBe(empty[0]);
      expect(await stored(other)).toBeGreaterThan(empty[1]!);
      expect((await linked.submit(other, signature.body)).status).toBe(200);
      expect((await linked.submit(entry, signature.body)).status).toBe(200);

      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      await entry.split.publish(entry.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
      await other.split.publish(other.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
    } finally {
      await linked.close();
      await h.close();
    }
  },
  120_000,
);
