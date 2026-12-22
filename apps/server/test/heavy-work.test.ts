// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A started server hashes a group's tree off the thread that answers requests. */
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connect } from "@petitions/adapter-postgres";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import type { GroupRootRow } from "@petitions/core";
import { randomBytes } from "@petitions/crypto";
import { groupRoot } from "@petitions/crypto/semaphore-identity";
import {
  dropMigratedSchema,
  TEST_DATABASE_URL,
  testSchemaName,
} from "../../../packages/adapter-postgres/src/testing.ts";
import { nextGroupRoot } from "../../../packages/core/src/services/membership/group-tree.ts";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { startServer } from "../src/start.ts";

/** Enough leaves that hashing them takes several hundred milliseconds. */
const MEMBERS = 6_000;
const leaves = Array.from({ length: MEMBERS }, () => BigInt("0x" + Buffer.from(randomBytes(31)).toString("hex")) + 1n);
const commitments = leaves.map(String);
const root = groupRoot(commitments);

/** Main as the tree reads it, holding `groupId` as one batch of the leaves above. */
function mainHolding(groupId: string) {
  const latest: GroupRootRow = { groupId, batchNo: 1, root, size: MEMBERS, slotNo: 1, slotMinutes: 15 };
  const storage = {
    getGroupRoot: async () => latest,
    groupRootEdge: async () => undefined,
    listCommitmentBatches: async () => [{ batchNo: 1, commitments }],
  };
  return { storage, latest };
}

const schema = testSchemaName("w");
const admin = connect(TEST_DATABASE_URL, { max: 1 });
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  await admin.unsafe(`create schema ${schema}`);
  const config = testConfig();
  server = await startServer({
    config,
    databaseUrl: `${TEST_DATABASE_URL}?search_path=${schema}`,
    pools: { main: 4, public: 2 },
    serverSecret: randomBytes(32),
    mailer: createCaptureMailer(),
    production: false,
    trustProxy: false,
    port: 0,
    host: "127.0.0.1",
    schedulerIntervalMilliseconds: 60_000,
    shutdownGraceMilliseconds: 2_000,
    assets: { entries: {}, style: "" },
  });
});

afterAll(async () => {
  await server.stop();
  await dropMigratedSchema(admin, schema);
  await admin.end();
});

it("keeps answering requests while a group's tree is rebuilt from every leaf, and reaches the same root", async () => {
  const main = mainHolding("answering");
  let rebuilt = false;
  const rebuild = nextGroupRoot(main.storage, "answering", main.latest, []).finally(() => (rebuilt = true));
  let answered = 0;
  while (!rebuilt) {
    expect((await server.app.request("/healthz")).status).toBe(200);
    answered++;
    await sleep(5);
  }
  expect(await rebuild).toEqual({ root, size: MEMBERS });
  expect(answered).toBeGreaterThan(20);
});

it("stops without waiting for a rebuild under way, which fails", async () => {
  const main = mainHolding("stopping");
  const rebuild = nextGroupRoot(main.storage, "stopping", main.latest, []);
  const failed = expect(rebuild).rejects.toThrow("off-thread work stopped");
  await sleep(50);
  await server.stop();
  await failed;
});
