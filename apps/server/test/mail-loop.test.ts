// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The whole server's mail: it goes out on its own, so a slow relay never holds up the scheduler, and a stop
 * in the middle of a batch finishes the message being sent and removes it from the queue before closing.
 */
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import type { MailMessage, Mailer } from "@petitions/core";
import { randomBytes, utf8 } from "@petitions/crypto";
import {
  createTestDatabase,
  TEST_DATABASE_URL,
  type TestDatabase,
} from "../../../packages/adapter-postgres/src/testing.ts";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { createSecretBox } from "../src/security/secret-box.ts";
import { startServer } from "../src/start.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitFor(condition: () => boolean | Promise<boolean>, milliseconds = 5_000) {
  for (const started = Date.now(); !(await condition());) {
    if (Date.now() - started > milliseconds) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A migrated schema with `count` due messages (each one's subject is its row id), and a server on it. */
async function serverWithQueue(count: number, mailer: Mailer, shutdownGraceMilliseconds = 5_000) {
  const database: TestDatabase = await createTestDatabase();
  cleanups.push(() => database.drop());
  const serverSecret = randomBytes(32);
  const secretBox = await createSecretBox(serverSecret);
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const id = randomUUID();
    ids.push(id);
    const message: MailMessage = { to: "someone@example.org", subject: id, text: "t" };
    await database.storage.enqueueEmail({
      id,
      sendAfter: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 3_600_000),
      sealedMessage: await secretBox.seal(utf8(JSON.stringify(message)), "email-queue"),
    });
  }
  const config = testConfig();
  const running = await startServer({
    config,
    databaseUrl: `${TEST_DATABASE_URL}${TEST_DATABASE_URL.includes("?") ? "&" : "?"}search_path=${database.schema}`,
    pools: { main: 4, public: 2 },
    serverSecret,
    mailer,
    production: false,
    trustProxy: false,
    port: 0,
    host: "127.0.0.1",
    schedulerIntervalMilliseconds: 100,
    shutdownGraceMilliseconds,
    assets: {
      entries: { "semaphore-wasm": { file: `/static/build/semaphore-${config.treeDepth}-test.wasm`, integrity: "" } },
      style: "",
    },
  });
  cleanups.push(() => running.stop());
  const queued = async () =>
    (await database.sql<{ id: string }[]>`select id from email_queue`).map((row) => row.id).sort();
  return { database, running, ids, queued };
}

it("keeps running the scheduler while a message waits on a slow relay", async () => {
  let release: () => void = () => undefined;
  const started: string[] = [];
  const mailer: Mailer = {
    send: (message) => {
      started.push(message.subject);
      return new Promise<void>((resolve) => (release = resolve));
    },
  };
  const { database, ids, queued } = await serverWithQueue(1, mailer);
  // The round before the server listens sends nothing.
  expect(started).toEqual([]);
  await waitFor(() => started.length === 1);
  // A message already past its use, which the scheduler's housekeeping removes on its next round.
  await database.storage.enqueueEmail({
    id: randomUUID(),
    sendAfter: new Date(Date.now() - 120_000),
    expiresAt: new Date(Date.now() - 60_000),
    sealedMessage: randomBytes(40),
  });
  await waitFor(async () => (await queued()).length === 1);
  expect(await queued()).toEqual(ids);
  release();
  await waitFor(async () => (await queued()).length === 0);
  expect(started).toEqual(ids);
}, 20_000);

it("on stop, finishes the message being sent, removes it from the queue, and leaves the rest queued", async () => {
  const sent: string[] = [];
  let sending = 0;
  const mailer: Mailer = {
    send: async (message) => {
      sending++;
      await new Promise((resolve) => setTimeout(resolve, 400));
      sent.push(message.subject);
      sending--;
    },
  };
  const { running, ids, queued } = await serverWithQueue(5, mailer, 1_000);
  await waitFor(() => sending === 1);
  await running.stop();
  await waitFor(() => sending === 0);
  expect(sent.length).toBeGreaterThan(0);
  const left = await queued();
  // Nothing sent is sent again by the next server, and nothing unsent is lost.
  expect(left.filter((id) => sent.includes(id))).toEqual([]);
  expect([...left, ...sent].sort()).toEqual([...ids].sort());
}, 20_000);
