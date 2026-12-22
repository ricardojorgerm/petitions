// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Servers on one main database, each a scratch node with a journal of its own, reaching each other over the real link. */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
  connect,
  createPostgresStorage,
  createSplitPublication,
  type PlacementRule,
  readScratchShards,
  type ScratchNode,
  type SplitPublication,
  type Sql,
} from "@petitions/adapter-postgres";
import { randomBytes, sha256 } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { TEST_DATABASE_URL } from "../../../packages/adapter-postgres/src/testing.ts";
import type { TestHarness } from "@petitions/test-helpers/integration/harness";
import { leaseScratchJournal } from "@petitions/test-helpers/integration/scratch";
import { createApp } from "../src/app.ts";
import { attachSplitPublication, buildDependencies } from "../src/dependencies.ts";
import { linkOverHttp, serveLink } from "../src/scratch/link.ts";
import { createSecretBox } from "../src/security/secret-box.ts";

type Listener = ReturnType<typeof serve>;

export interface LinkedServer {
  /** Where browsers reach it. */
  origin: string;
  /** Where the other nodes reach it. */
  linkAddress: string;
  split: SplitPublication;
  context: TestHarness["context"];
}

async function listening(listener: Listener): Promise<string> {
  await once(listener, "listening");
  return `127.0.0.1:${(listener.address() as AddressInfo).port}`;
}

/**
 * `count` servers on the harness's main database, each with a journal of its own on the test Valkey. `close` stops
 * them and gives the journals back.
 */
export async function startLinkedServers(
  harness: TestHarness,
  count: number,
  options: { copies?: number; place?: PlacementRule } = {},
) {
  const { schema, sql } = harness.database;
  // The servers' `SERVER_SECRET`, which the link's calls are signed under, the operator's commands' too.
  const serverSecret = randomBytes(32);
  const box = await createSecretBox(serverSecret);
  const pools: Sql[] = [];
  const listeners: Listener[] = [];
  const servers: LinkedServer[] = [];
  const journals: Awaited<ReturnType<typeof leaseScratchJournal>>[] = [];
  for (let index = 0; index < count; index++) {
    const main = connect(TEST_DATABASE_URL, { max: 6, schema });
    pools.push(main);
    const journal = await leaseScratchJournal();
    journals.push(journal);
    const answering: { node?: ScratchNode } = {};
    const link = serveLink({ hostname: "127.0.0.1", port: 0, box, answer: (call) => answering.node!.answer(call) });
    listeners.push(link);
    const linkAddress = await listening(link);
    const split = await createSplitPublication({
      main,
      journal: journal.url,
      context: harness.context,
      address: linkAddress,
      transport: linkOverHttp(box),
      ...options,
    });
    answering.node = split.node;
    const storage = createPostgresStorage(main);
    const built = await buildDependencies({
      config: harness.context.config,
      storage,
      clock: harness.clock,
      region: portugal,
      serverSecret,
      mailer: { send: async () => undefined },
    });
    // The harness's passkeys and keys, on this server's own storage.
    const dependencies = { ...built, context: { ...harness.context, storage } };
    attachSplitPublication(dependencies, split);
    const server = serve({ fetch: createApp(dependencies).fetch, hostname: "127.0.0.1", port: 0 });
    listeners.push(server);
    servers.push({
      origin: `http://${await listening(server)}`,
      linkAddress,
      split,
      context: dependencies.context,
    });
  }

  /** Sends a prepared signature to a server, as a browser does. */
  async function submit(server: LinkedServer, body: unknown): Promise<Response> {
    return fetch(`${server.origin}/api/submissions`, {
      method: "POST",
      headers: { origin: harness.context.config.site.origin, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  return {
    servers,
    serverSecret,
    submit,
    /** The nodes reconcile in turn until a turn in which none finds anything to do. */
    async settle(): Promise<void> {
      for (let turn = 0; turn < 12; turn++) {
        let progressed = false;
        for (const { split } of servers) progressed = (await split.node.reconcile()).progressed || progressed;
        if (!progressed) return;
      }
    },
    /** Whether a ticket's shard is owned, as main names it now, by the node of `server`. */
    async ticketsOwnedBy(server: LinkedServer) {
      const owners = new Map((await readScratchShards(sql)).map((row) => [row.shard, row.owner]));
      return async (token: Uint8Array) => owners.get((await sha256(token))[0]! >>> 4) === server.split.node.id;
    },
    async close(): Promise<void> {
      for (const listener of listeners) {
        listener.close();
        (listener as { closeAllConnections?: () => void }).closeAllConnections?.();
      }
      await Promise.allSettled(servers.map(({ split }) => split.node.close()));
      await Promise.all(journals.map((journal) => journal.release()));
      await Promise.all(pools.map((pool) => pool.end({ timeout: 5 })));
    },
  };
}
