// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The whole server as the operator starts it, with split storage: it migrates,
 * publishes before serving, reports readiness, and stops cleanly. And a server for another region than
 * Portugal: it loads the configured pack from its folder and serves that pack's guide.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { connect } from "@petitions/adapter-postgres";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { randomBytes } from "@petitions/crypto";
import { dropMigratedSchema, TEST_DATABASE_URL } from "../../../packages/adapter-postgres/src/testing.ts";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, scratchJournal } from "@petitions/test-helpers/integration/scratch";
import { startServer } from "../src/start.ts";

const withSchema = (url: string, schema: string) => `${url}${url.includes("?") ? "&" : "?"}search_path=${schema}`;

it.skipIf(!hasScratchJournals)(
  "boots with split storage, publishes before serving, answers readiness and drains on stop",
  async () => {
    const schema = "b_" + randomUUID().replaceAll("-", "").slice(0, 16);
    const main = connect(TEST_DATABASE_URL, { max: 1 });
    await main.unsafe(`create schema ${schema}`);
    const config = testConfig();
    let stop: (() => Promise<void>) | undefined;
    const handlers = () => [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
    const before = handlers();
    try {
      const running = await startServer({
        config,
        databaseUrl: withSchema(TEST_DATABASE_URL, schema),
        scratchValkeyUrl: await scratchJournal(),
        pools: { main: 4, public: 2 },
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        production: false,
        trustProxy: false,
        port: 0,
        host: "127.0.0.1",
        schedulerIntervalMilliseconds: 60_000,
        shutdownGraceMilliseconds: 2_000,
        // Built prover assets of the configured depth, which start-up insists on before serving.
        assets: {
          entries: {
            "semaphore-wasm": { file: `/static/build/semaphore-${config.treeDepth}-test.wasm`, integrity: "" },
          },
          style: "",
        },
      });
      stop = running.stop;
      expect(handlers()).toEqual(before.map((count) => count + 1));
      const status = async (path: string) => (await running.app.request(path)).status;
      expect(await status("/healthz")).toBe(200);
      expect(await status("/readyz")).toBe(200);
      expect(await status("/readyz/intake")).toBe(200);

      // It published a first projection before serving, and its node was given every shard.
      const [marker] = await main.unsafe(`select cutoff from ${schema}.publication_state`);
      expect(new Date(marker!.cutoff as Date).getTime()).toBeGreaterThan(0);
      const [shards] = await main.unsafe(`select count(distinct owner)::int as owners, count(*)::int as n
        from ${schema}.scratch_shards`);
      expect(shards).toEqual({ owners: 1, n: 18 });

      await running.stop();
      stop = undefined;
      // Its signal handlers go with it: a later start in this process adds the only ones.
      expect(handlers()).toEqual(before);
      // Once stopping, it tells the load balancer to send no more traffic; liveness is unaffected.
      expect(await status("/readyz")).toBe(503);
      expect(await status("/readyz/intake")).toBe(503);
      expect(await status("/healthz")).toBe(200);
      // A second stop request is harmless.
      await expect(running.stop()).resolves.toBeUndefined();
    } finally {
      await stop?.();
      await dropMigratedSchema(main, schema);
      await main.end();
    }
  },
  60_000,
);

it("serves the region its configuration names, from that region's folder, and refuses one that is not installed", async () => {
  const schema = "r_" + randomUUID().replaceAll("-", "").slice(0, 16);
  const admin = connect(TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`create schema ${schema}`);
  const base = testConfig();
  const settings = (region: string) => ({
    config: { ...base, site: { ...base.site, region }, undertakingVersion: "zz-1" },
    databaseUrl: withSchema(TEST_DATABASE_URL, schema),
    pools: { main: 4, public: 2 },
    serverSecret: randomBytes(32),
    mailer: createCaptureMailer(),
    production: false,
    trustProxy: false,
    port: 0,
    host: "127.0.0.1",
    schedulerIntervalMilliseconds: 60_000,
    shutdownGraceMilliseconds: 2_000,
    assets: {
      entries: {
        "semaphore-wasm": { file: `/static/build/semaphore-${base.treeDepth}-test.wasm`, integrity: "" },
      },
      style: "",
    },
  });
  let stop: (() => Promise<void>) | undefined;
  try {
    await expect(startServer(settings("xx"))).rejects.toThrow('region pack "xx" is not installed');
    const running = await startServer(settings("_template"));
    stop = running.stop;
    const guide = await running.app.request("/ajuda/guia");
    expect(guide.status).toBe(200);
    expect(await guide.text()).toContain("How to meet the law on petitions");
    expect((await running.app.request("/ajuda/lei-das-peticoes")).status).toBe(404);
    expect(await (await running.app.request("/ajuda?sec=criadores")).text()).toContain('href="/ajuda/guia"');
  } finally {
    await stop?.();
    await dropMigratedSchema(admin, schema);
    await admin.end();
  }
}, 60_000);
