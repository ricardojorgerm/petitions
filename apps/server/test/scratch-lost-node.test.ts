// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The operator's commands on the scratch nodes, run as the operator runs them while the servers answer the link. */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { readScratchNodes, readScratchShards } from "@petitions/adapter-postgres";
import { toBase64Url } from "@petitions/crypto";
import { TEST_DATABASE_URL } from "../../../packages/adapter-postgres/src/testing.ts";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals } from "@petitions/test-helpers/integration/scratch";
import { startLinkedServers } from "./linked-servers.ts";

const command = (name: string) => fileURLToPath(new URL(`../src/cli/${name}`, import.meta.url));

/** Runs an operator command in a process of its own, while this one's servers go on answering. */
async function run(name: string, args: readonly string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [command(name), ...args], {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      timeout: 60_000,
    });
    return { status: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: failed.code, output: `${failed.stdout}${failed.stderr}` };
  }
}

/** One running server on the harness's main, and what an operator's command needs to reach it. */
async function oneServer(h: TestHarness) {
  const linked = await startLinkedServers(h, 1);
  const env = {
    DATABASE_URL: `${TEST_DATABASE_URL}${TEST_DATABASE_URL.includes("?") ? "&" : "?"}search_path=${h.database.schema}`,
    SERVER_SECRET: toBase64Url(linked.serverSecret),
  };
  return { linked, env, id: linked.servers[0]!.split.node.id, address: linked.servers[0]!.linkAddress };
}

it.skipIf(!hasScratchJournals)(
  "gives up a node whose journal was lost only when the operator names it gone, and then takes it off main's list",
  async () => {
    const h = await createHarness();
    const { linked, env, id, address } = await oneServer(h);
    try {
      const main = h.database.sql;
      // The journal volume was lost: the server started again under a new id at the same address, and main still
      // names the old id for half the shards, with no copy anywhere else.
      await main`insert into scratch_nodes (id, host, copies) values ('lost', ${address}, 1)`;
      await main`update scratch_shards set owner = 'lost' where shard < 9`;

      const refused = await run("scratch-discard-cli.ts", ["--lose-unpublished"], env);
      expect(refused.status).toBe(1);
      expect(refused.output).toContain("scratch node lost did not answer");
      const unknown = await run("scratch-discard-cli.ts", ["--lose-unpublished", "--without", "nobody"], env);
      expect(unknown.status).toBe(1);
      expect(unknown.output).toContain("main lists no scratch node nobody");
      expect((await readScratchNodes(main)).map((node) => node.id).sort()).toEqual([id, "lost"].sort());

      const discarded = await run("scratch-discard-cli.ts", ["--lose-unpublished", "--without", "lost"], env);

      expect(discarded.status).toBe(0);
      expect(discarded.output).toContain(`Node ${id}: emptied; it held 0 operations.`);
      expect(discarded.output).toContain(
        "Node lost: declared gone and taken off main's list; what only it held is lost.",
      );
      expect((await readScratchNodes(main)).map((node) => node.id)).toEqual([id]);
      expect(new Set((await readScratchShards(main)).map((row) => row.owner))).toEqual(new Set([id]));
      expect((await run("scratch-reconcile-cli.ts", [], env)).status).toBe(0);
    } finally {
      await linked.close();
      await h.close();
    }
  },
);

it.skipIf(!hasScratchJournals)(
  "names the missing setting when a node main lists has no address the commands can reach",
  async () => {
    const h = await createHarness();
    const { linked, env, id } = await oneServer(h);
    try {
      // As main lists a single node started without SCRATCH_NODE_ADDRESS.
      await h.database.sql`update scratch_nodes set host = '' where id = ${id}`;

      for (const [name, args] of [
        ["scratch-reconcile-cli.ts", ["--repair"]],
        ["scratch-discard-cli.ts", ["--lose-unpublished"]],
      ] as const) {
        const refused = await run(name, args, env);
        expect(refused.status).toBe(1);
        expect(refused.output).toContain(
          `scratch node ${id} has no address: start its server with SCRATCH_NODE_ADDRESS`,
        );
      }
    } finally {
      await linked.close();
      await h.close();
    }
  },
);
