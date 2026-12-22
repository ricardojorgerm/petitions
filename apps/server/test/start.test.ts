// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { BlockList } from "node:net";
import { vi } from "vitest";
import type { Sql } from "@petitions/adapter-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { checkSettings, settingsFromEnvironment } from "../src/start.ts";
import { warnUnlessStandbyOfMain } from "../src/databases.ts";

describe("boot settings and health probes", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(() => harness.close());

  it("reads TRUST_PROXY as none, any private proxy, or the listed ones, and refuses an entry it cannot read", async () => {
    const trust = async (value?: string) =>
      (
        await settingsFromEnvironment({
          SERVER_SECRET: "A".repeat(43),
          ...(value === undefined ? {} : { TRUST_PROXY: value }),
        })
      ).trustProxy;
    for (const none of [undefined, "", "0"]) expect(await trust(none)).toBe(false);
    expect(await trust("1")).toBe(true);
    const listed = await trust(" 10.0.0.5 , 10.0.1.0/24 ");
    expect(listed).toBeInstanceOf(BlockList);
    expect((listed as BlockList).check("10.0.1.9", "ipv4")).toBe(true);
    expect((listed as BlockList).check("10.0.0.6", "ipv4")).toBe(false);
    await expect(trust("10.0.0.5,proxy.internal")).rejects.toThrow("TRUST_PROXY");
  });

  it("reads a secret pasted with surrounding whitespace, and refuses a port outside 1 to 65535", async () => {
    const pasted = await settingsFromEnvironment({ SERVER_SECRET: ` ${"A".repeat(43)}\n` });
    const plain = await settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43) });
    expect(pasted.serverSecret).toEqual(plain.serverSecret);
    expect((await settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), PORT: "8080" })).port).toBe(8080);
    for (const port of ["0", "65536", "http"])
      await expect(settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), PORT: port })).rejects.toThrow(/PORT/);
  });

  it("reads pools and the read replica from the environment", async () => {
    const plain = await settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43) });
    expect(plain.pools).toEqual({ main: 10, public: 10 });
    expect(plain.shutdownGraceMilliseconds).toBe(25_000);
    const scaled = await settingsFromEnvironment({
      SERVER_SECRET: "A".repeat(43),
      MAIN_POOL_MAX: "4",
      PUBLIC_POOL_MAX: "6",
      PUBLIC_DATABASE_URL: "postgres://replica/p",
      SHUTDOWN_GRACE_SECONDS: "10",
    });
    expect(scaled.pools).toEqual({ main: 4, public: 6 });
    expect(plain.scratchCopies).toBe(1);
    const node = { SERVER_SECRET: "A".repeat(43), SCRATCH_VALKEY_URL: "valkey://scratch-journal" };
    const linked = await settingsFromEnvironment({
      ...node,
      SCRATCH_NODE_ADDRESS: "node-0.nodes:3001",
      SCRATCH_COPIES: "5",
    });
    expect(linked.scratchNodeAddress).toEqual({ host: "node-0.nodes:3001", port: 3001 });
    // More copies than there are nodes is accepted: the server runs with the copies there are, and says so.
    expect(linked.scratchCopies).toBe(5);
    expect(() => checkSettings(linked)).not.toThrow();
    for (const address of ["node-0.nodes", "http://node-0.nodes:3001", "node-0.nodes:3001/path", ":3001"])
      await expect(settingsFromEnvironment({ ...node, SCRATCH_NODE_ADDRESS: address })).rejects.toThrow(
        /SCRATCH_NODE_ADDRESS must be host:port/,
      );
    expect(() => checkSettings({ ...linked, port: 3001 })).toThrow(/a port other than PORT/);
    const { scratchValkeyUrl: _without, ...noJournal } = linked;
    expect(() => checkSettings({ ...noJournal, scratchCopies: 1 })).toThrow(
      /SCRATCH_NODE_ADDRESS needs SCRATCH_VALKEY_URL/,
    );
    for (const copies of ["0", "two", "1.5"])
      await expect(settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), SCRATCH_COPIES: copies })).rejects.toThrow(
        /SCRATCH_COPIES must be a whole number of at least 1/,
      );
    expect(scaled.publicDatabaseUrl).toBe("postgres://replica/p");
    expect(scaled.shutdownGraceMilliseconds).toBe(10_000);
    await expect(settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), MAIN_POOL_MAX: "0" })).rejects.toThrow(
      /MAIN_POOL_MAX/,
    );
    await expect(settingsFromEnvironment({ NODE_ENV: "production" })).rejects.toThrow(/SERVER_SECRET/);
    for (const mail of [{}, { SMTP_URL: "smtp://localhost" }, { MAIL_FROM: "petitions@example.org" }])
      await expect(
        settingsFromEnvironment({ NODE_ENV: "production", SERVER_SECRET: "A".repeat(43), ...mail }),
      ).rejects.toThrow(/SMTP_URL and MAIL_FROM/);
  });

  it("reads the scratch journal's Valkey address, and refuses any other form by name", async () => {
    for (const url of ["valkey://scratch-journal:6379", "valkeys://user:secret@scratch-journal/2"])
      expect(
        (await settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), SCRATCH_VALKEY_URL: url })).scratchValkeyUrl,
      ).toBe(url);
    for (const url of ["scratch-journal:6379", "redis://scratch-journal:6379", "valkey://", "valkey://host/db"])
      await expect(settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), SCRATCH_VALKEY_URL: url })).rejects.toThrow(
        /SCRATCH_VALKEY_URL must be valkey:\/\//,
      );
  });

  it("reads the list store's address only when given, and refuses any other form by name", async () => {
    const base = { SERVER_SECRET: "A".repeat(43) };
    expect(await settingsFromEnvironment(base)).not.toHaveProperty("sharedFiles");
    const store = { ...base, LIST_STORAGE_URL: "http://key:secret@garage:3900/petitions-lists?region=garage" };
    expect((await settingsFromEnvironment(store)).sharedFiles).toBeDefined();
    for (const url of [
      "garage:3900/lists",
      "http://garage:3900/lists",
      "http://key:secret@garage:3900/",
      "http://key:secret%2@garage:3900/lists",
    ])
      await expect(settingsFromEnvironment({ ...base, LIST_STORAGE_URL: url })).rejects.toThrow(
        /LIST_STORAGE_URL must be http\(s\):\/\/<key id>:<secret>@<host>/,
      );
  });

  it("refuses a setting this release no longer reads, by name, rather than ignoring it", async () => {
    const removed = {
      JOURNAL_DATABASE_URL: ["postgres://journal/j", "removals are recorded in main (DATABASE_URL) only"],
      JOURNAL_REPLICA_DATABASE_URLS: ['["postgres://second-journal/j"]', "removals are recorded in main"],
      REQUIRE_DATABASE_JOURNAL: ["1", "removals are recorded in main"],
      SCRATCH_DATABASE_URL: ["postgres://scratch/s", "its own Valkey, SCRATCH_VALKEY_URL"],
      SCRATCH_POOL_MAX: ["4", "its own Valkey, SCRATCH_VALKEY_URL"],
      SCRATCH_RECONCILE_OTHER_URLS: ['["postgres://scratch-2/s"]', "over the link"],
    };
    for (const [name, [value, replacement]] of Object.entries(removed)) {
      const refusal = settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), [name]: value });
      await expect(refusal).rejects.toThrow(`${name} is no longer a setting (`);
      await expect(refusal).rejects.toThrow(replacement);
    }
  });

  it("refuses settings that need a scratch journal without one", async () => {
    const base = await settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), DATABASE_URL: "postgres://main/m" });
    const scratch = { scratchValkeyUrl: "valkey://scratch-journal" };
    expect(() => checkSettings({ ...base, scratchCopies: 2 })).toThrow(/SCRATCH_COPIES needs SCRATCH_VALKEY_URL/);
    expect(() => checkSettings({ ...base, production: true })).toThrow(/SCRATCH_VALKEY_URL is required/);
    expect(() => checkSettings({ ...base, publicDatabaseUrl: "postgres://replica/p" })).toThrow(/needs SCRATCH/);
    expect(() => checkSettings({ ...base, ...scratch, publicDatabaseUrl: "postgres://replica/p" })).not.toThrow();
  });

  it("warns, and still starts, when the public reader is not main's standby", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const main = vi.fn(async () => [{ cluster: "123", database: "main" }]) as unknown as Sql;
      const reader = (cluster: string, standby: boolean) => vi.fn(async () => [{ cluster, standby }]) as unknown as Sql;
      await warnUnlessStandbyOfMain(main, reader("123", true));
      expect(warn).not.toHaveBeenCalled();
      for (const other of [reader("123", false), reader("456", true)]) {
        warn.mockClear();
        await warnUnlessStandbyOfMain(main, other);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/PUBLIC_DATABASE_URL is not a standby of main/));
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("answers liveness always and readiness only while the process should get traffic", async () => {
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    let ready = true;
    dependencies.ready = async () => ready;
    const app = createApp(dependencies);
    expect((await app.request("/healthz")).status).toBe(200);
    expect((await app.request("/readyz")).status).toBe(200);
    expect((await app.request("/readyz/intake")).status).toBe(200);
    dependencies.intakeReady = async () => false;
    expect((await app.request("/readyz/intake")).status).toBe(503);
    expect((await app.request("/readyz")).status).toBe(200);
    ready = false;
    expect((await app.request("/healthz")).status).toBe(200);
    expect((await app.request("/readyz")).status).toBe(503);
  });

  it("serves extra pages before the petition routes", async () => {
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    const app = createApp(dependencies, () => {}, {
      registerExtraRoutes: (app) => app.get("/demo", (c) => c.text("guide")),
    });
    const response = await app.request("/demo");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("guide");
  });
});
