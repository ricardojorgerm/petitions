// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A scratch node killed outright (SIGKILL) loses nothing it acknowledged: restarted on its journal, it holds it again. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readScratchShards } from "@petitions/adapter-postgres";
import { randomBytes, toHex } from "@petitions/crypto";
import { hmacSha256 } from "@petitions/crypto/primitives";
import { TEST_DATABASE_URL } from "../../../packages/adapter-postgres/src/testing.ts";
import { publish, registerMember, sign } from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, scratchJournal, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { linkOverHttp, serveLink } from "../src/scratch/link.ts";

const nodeProcess = fileURLToPath(new URL("./scratch-node-process.ts", import.meta.url));

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts the node process and waits until it serves; answers the process and the node's id. */
async function startNode(env: Record<string, string>): Promise<{ child: ChildProcess; id: string }> {
  const child = spawn(process.execPath, [nodeProcess], { env: { PATH: process.env["PATH"] ?? "", ...env } });
  child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  let output = "";
  for await (const chunk of child.stdout) {
    output += String(chunk);
    const ready = /ready (\S+)/.exec(output);
    if (ready) return { child, id: ready[1]! };
  }
  throw new Error(`the scratch node process ended before it served (status ${child.exitCode})`);
}

it.skipIf(!hasScratchJournals)(
  "publishes once a signature a node acknowledged before it was killed outright, after it restarts on its journal",
  async () => {
    const h = await createHarness();
    const children: ChildProcess[] = [];
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "killed-" + randomUUID().slice(0, 8) });
      await h.closeSlot();

      // This process publishes; the node in the other process should own every shard.
      const key = randomBytes(32);
      const box = { mac: (_context: string, body: Uint8Array) => hmacSha256(key, body) };
      const port = await freePort();
      const self = { id: "" };
      const split = await splitPublication({
        main: h.database.sql,
        context: h.context,
        address: `127.0.0.1:${port}`,
        transport: linkOverHttp(box),
        place: (nodes) =>
          new Map(Array.from({ length: 18 }, (_, shard) => [shard, [nodes.find((id) => id !== self.id) ?? self.id]])),
      });
      self.id = split.node.id;
      const link = serveLink({ hostname: "127.0.0.1", port, box, answer: split.node.answer });
      await once(link, "listening");
      h.context.intake = split.intake;
      await split.publish(h.context);
      const env = {
        MAIN_URL: TEST_DATABASE_URL,
        MAIN_SCHEMA: h.database.schema,
        JOURNAL: await scratchJournal(),
        NODE_PORT: String(await freePort()),
        LINK_KEY: toHex(key),
        PARENT: split.node.id,
        NOW: h.clock.now().toISOString(),
        SLOT_MINUTES: String(h.context.settings().slotMinutes),
      };
      const first = await startNode(env);
      children.push(first.child);
      const ownedByChild = async () => (await readScratchShards(h.database.sql)).every((row) => row.owner === first.id);
      await expect.poll(async () => (await split.node.reconcile(), ownedByChild()), { timeout: 30_000 }).toBe(true);
      const before = await h.database.countSubmissions(petition.petitionId);

      expect((await sign(h, signer, petition, { fullName: "Acknowledged, then killed" })).ok).toBe(true);
      first.child.kill("SIGKILL");
      await once(first.child, "exit");

      // Restarted on the same journal: it waits out the killed process's lease, and is the same node.
      const second = await startNode(env);
      children.push(second.child);
      expect(second.id).toBe(first.id);
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      await split.publish(h.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
      await split.publish(h.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
      link.close();
    } finally {
      for (const child of children) child.kill("SIGKILL");
      await h.close();
    }
  },
  120_000,
);
