// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
const device = vi.hoisted(() => ({ records: new Map<string, unknown>(), deletions: [] as string[][] }));
/** Every table built, however its module declares it, with its prefix; and the tables last registered. */
const built = vi.hoisted(() => new Map<unknown, string>());
const registered = vi.hoisted(() => new Set<unknown>());
vi.mock("../src/lib/site/device-tables.ts", async (original) => {
  const actual = await original<typeof import("../src/lib/site/device-tables.ts")>();
  return {
    ...actual,
    deviceTable: ((spec) => {
      const table = actual.deviceTable(spec);
      built.set(table, spec.prefix);
      return table;
    }) as typeof actual.deviceTable,
    useTables: ((...tables) => {
      registered.clear();
      for (const table of tables) registered.add(table);
      actual.useTables(...tables);
    }) as typeof actual.useTables,
  };
});
vi.mock("../src/lib/site/device-store.ts", async () => {
  const store = (await import("./device-memory.ts")).memoryDeviceStore(device.records);
  return {
    ...store,
    // Slower than a map, so that two writers without a lock would interleave.
    getRecord: async (key: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return store.getRecord(key);
    },
    deleteRecords: async (keys: readonly string[]) => {
      device.deletions.push([...keys]);
      await store.deleteRecords(keys);
    },
  };
});
import {
  deleteTogether,
  deviceTable,
  isArray,
  isNumber,
  isString,
  shaped,
  useTables,
} from "../src/lib/site/device-tables.ts";
import { sweepDevicePrivacy } from "../src/lib/site/retention.ts";
import { forgetOnDevice, type UnlockedAccount } from "../src/lib/account/index.ts";

interface Note {
  text: string;
  expiresAt: number;
}
const note = (stored: unknown) => shaped<Note>(stored, { text: isString, expiresAt: isNumber });
const notes = deviceTable<Note>({ prefix: "test-note:", sealed: true, decode: note, scope: "device" });
const counters = deviceTable<number>({
  prefix: "test-counter:",
  sealed: false,
  decode: (stored) => (typeof stored === "number" ? stored : undefined),
  scope: "public",
});

beforeEach(() => {
  device.records.clear();
  device.deletions.length = 0;
});

describe("a table", () => {
  it("reads a value that does not have its shape as absent", async () => {
    device.records.set("test-note:good", { text: "kept", expiresAt: 1 });
    device.records.set("test-note:bad", { text: 7 });
    expect(await notes.get("good")).toEqual({ text: "kept", expiresAt: 1 });
    expect(await notes.get("bad")).toBeUndefined();
    expect((await notes.list()).map((entry) => entry.id)).toEqual(["good"]);
    expect(await notes.listAll()).toEqual([
      { id: "good", value: { text: "kept", expiresAt: 1 } },
      { id: "bad", value: undefined },
    ]);
  });

  it("reads a record past its own expiry as absent", async () => {
    const expiring = deviceTable<Note>({
      prefix: "test-expiring:",
      sealed: true,
      decode: note,
      scope: "device",
      expiresAt: (value) => value.expiresAt,
    });
    await expiring.put("old", { text: "old", expiresAt: Date.now() - 1 });
    await expiring.put("new", { text: "new", expiresAt: Date.now() + 60_000 });
    expect(await expiring.get("old")).toBeUndefined();
    expect((await expiring.list()).map((entry) => entry.id)).toEqual(["new"]);
    const again = { text: "again", expiresAt: Date.now() + 60_000 };
    expect(await expiring.update("old", (current) => current ?? again)).toEqual(again);
  });

  it("lists only the ids that start with what it is asked for", async () => {
    for (const id of ["a:1", "a:2", "b:1"]) await counters.put(id, 1);
    expect((await counters.list("a:")).map((entry) => entry.id)).toEqual(["a:1", "a:2"]);
  });

  it("runs read-modify-writes of a record one at a time, so none is lost", async () => {
    await Promise.all(Array.from({ length: 10 }, () => counters.update("hits", (current = 0) => current + 1)));
    expect(device.records.get("test-counter:hits")).toBe(10);
  });

  it("writes nothing for an unchanged value, and deletes what `update` answers with undefined", async () => {
    device.records.set("test-counter:x", 3);
    let writes = 0;
    const set = device.records.set.bind(device.records);
    device.records.set = (key, value) => (writes++, set(key, value));
    try {
      expect(await counters.update("x", (current) => current)).toBe(3);
      expect(writes).toBe(0);
    } finally {
      device.records.set = set;
    }
    // A record that does not decode is deleted too.
    device.records.set("test-counter:y", "not a number");
    await counters.update("x", () => undefined);
    await counters.update("y", () => undefined);
    expect([...device.records.keys()]).toEqual([]);
  });

  it("deletes several records, of one table or several, in one deletion", async () => {
    for (const id of ["a", "b"]) await counters.put(id, 1);
    await notes.put("c", { text: "c", expiresAt: 1 });
    await counters.deleteMany(["a", "b"]);
    await deleteTogether([{ table: notes, id: "c" }]);
    expect(device.deletions).toEqual([["test-counter:a", "test-counter:b"], ["test-note:c"]]);
    expect([...device.records.keys()]).toEqual([]);
  });

  it("refuses to register a prefix another table's keys could share", () => {
    const table = (prefix: string) => deviceTable({ prefix, sealed: false, decode: () => undefined, scope: "device" });
    for (const prefix of ["test-note:x", "test-"]) expect(() => useTables(notes, table(prefix))).toThrow(/overlaps/);
  });
});

describe("the sweep and forgetting an account reach a registered table, wherever it is declared", () => {
  const now = Date.now();
  /** Expiring, and an account's by its id. */
  const visits = deviceTable<Note>({
    prefix: "test-visit:",
    sealed: true,
    decode: note,
    scope: "account",
    expiresAt: (value) => value.expiresAt,
  });
  /** An account's by what it holds, with an entry of its own it takes along. */
  const owned = deviceTable<{ owner: string; linked: string; entries: number[] }>({
    prefix: "test-owned:",
    sealed: false,
    decode: (stored) =>
      shaped<{ owner: string; linked: string; entries: number[] }>(stored, {
        owner: isString,
        linked: isString,
        entries: isArray,
      }),
    scope: "account",
    ownedBy: (value, account) => value.owner === account.accountId,
    alsoForget: async ({ value }) => [{ table: notes, id: value.linked }],
    prune: (value, at) => {
      const entries = value.entries.filter((entry) => entry > at);
      return entries.length === value.entries.length ? value : entries.length ? { ...value, entries } : undefined;
    },
  });

  beforeEach(() => useTables(notes, counters, visits, owned));

  it("sweeps each table by its own expiry, and drops what no longer reads in an expiring one", async () => {
    await visits.put("account:old", { text: "old", expiresAt: now - 1 });
    await visits.put("account:new", { text: "new", expiresAt: now + 60_000 });
    device.records.set("test-visit:account:broken", { text: 1 });
    // A table without an expiry keeps what it holds, readable or not.
    device.records.set("test-note:broken", { text: 1 });
    await owned.put("x", { owner: "account", linked: "n", entries: [now - 1, now + 60_000] });
    await owned.put("y", { owner: "account", linked: "n", entries: [now - 1] });
    await sweepDevicePrivacy(now);
    expect([...device.records.keys()].sort()).toEqual(["test-note:broken", "test-owned:x", "test-visit:account:new"]);
    expect(device.records.get("test-owned:x")).toMatchObject({ entries: [now + 60_000] });
  });

  it("forgets a record only once a write to it in progress has finished, so the write cannot put it back", async () => {
    const unlocked = { accountId: "account", amk: new Uint8Array(32), keyring: { identitySecret: "s" } };
    await visits.put("account", { text: "mine", expiresAt: now + 60_000 });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const writing = visits.update("account", async () => {
      await gate;
      return { text: "rewritten", expiresAt: now + 60_000 };
    });
    const forgetting = forgetOnDevice("account", unlocked as unknown as UnlockedAccount);
    await new Promise((resolve) => setTimeout(resolve, 20));
    finish();
    await Promise.all([writing, forgetting]);
    expect(device.records.has("test-visit:account")).toBe(false);
  });

  it("forgets the account's records in every table of its scope, by id or by what they hold, and nothing else", async () => {
    const unlocked = { accountId: "account", amk: new Uint8Array(32), keyring: { identitySecret: "s" } };
    await visits.put("account", { text: "mine", expiresAt: now + 60_000 });
    await visits.put("account:draft", { text: "mine", expiresAt: now + 60_000 });
    await visits.put("accountant", { text: "another's", expiresAt: now + 60_000 });
    device.records.set("test-visit:account:broken", "unreadable, but named by the account");
    await owned.put("x", { owner: "account", linked: "linked", entries: [now + 60_000] });
    await owned.put("y", { owner: "other", linked: "other-linked", entries: [now + 60_000] });
    for (const id of ["linked", "other-linked", "account"])
      await notes.put(id, { text: "device", expiresAt: now + 60_000 });
    await counters.put("account", 1);
    await forgetOnDevice("account", unlocked as unknown as UnlockedAccount);
    expect([...device.records.keys()].sort()).toEqual([
      "test-counter:account",
      "test-note:account",
      "test-note:other-linked",
      "test-owned:y",
      "test-visit:accountant",
    ]);
  });
});

describe("pages/all-device-tables.ts", () => {
  it("names every table declared in the client, so a page that sweeps or forgets loads them all", async () => {
    const { useAllDeviceTables } = await import("../src/pages/all-device-tables.ts");
    const source = join(import.meta.dirname, "../src");
    const declaring = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith("device-tables.ts") &&
        /\bdeviceTable(<[^>]*>)?\(/.test(readFileSync(join(source, file), "utf8")),
    );
    expect(declaring.length).toBeGreaterThan(5);
    for (const file of declaring) await import(join(source, file));
    useAllDeviceTables();
    const named = new Set([...registered].map((table) => built.get(table)));
    expect([...built.values()].filter((prefix) => !named.has(prefix) && !prefix.startsWith("test-"))).toEqual([]);
  });
});
