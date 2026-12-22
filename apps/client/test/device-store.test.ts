// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * A small IndexedDB: one object store whose transactions work on a copy, written back when they complete and
 * dropped when they abort. Counts the connections opened and the transactions started.
 */
function fakeIndexedDB() {
  const state = {
    data: new Map<string, unknown>(),
    opened: [] as {
      closed: boolean;
      onclose?: (() => void) | undefined;
      onversionchange?: (() => void) | undefined;
      close(): void;
    }[],
    transactions: 0,
    /** A key whose deletion fails, as a storage error would. */
    failDelete: undefined as string | undefined,
  };
  const inRange = (key: string, range?: { lower: string; upper: string }) =>
    !range || (key >= range.lower && key <= range.upper);
  // Transactions run one after another, as IndexedDB runs overlapping write transactions.
  let previous: Promise<unknown> = Promise.resolve();
  function transaction() {
    state.transactions++;
    let staged = new Map<string, unknown>();
    let ended: () => void = () => undefined;
    const ready = previous.then(() => {
      staged = new Map(state.data);
    });
    previous = ready.then(() => new Promise<void>((resolve) => (ended = resolve)));
    let pending = 0;
    let done = false;
    const started = {
      error: null as unknown,
      oncomplete: undefined as (() => void) | undefined,
      onabort: undefined as (() => void) | undefined,
      abort() {
        if (done) throw new DOMException("finished", "InvalidStateError");
        done = true;
        ended();
        queueMicrotask(() => started.onabort?.());
      },
      objectStore: () => store,
    };
    const finish = () =>
      setTimeout(() => {
        if (done || pending > 0) return;
        done = true;
        state.data = staged;
        ended();
        started.oncomplete?.();
      });
    const request = <T>(work: () => T) => {
      const answer: { result?: T; onsuccess?: () => void } = {};
      pending++;
      void ready.then(() => {
        pending--;
        if (done) return;
        try {
          answer.result = work();
          answer.onsuccess?.();
        } catch (error) {
          started.error = error;
          started.abort();
          return;
        }
        if (pending === 0) finish();
      });
      return answer;
    };
    const sorted = (range?: { lower: string; upper: string }) =>
      [...staged.keys()].filter((key) => inRange(key, range)).sort();
    const store = {
      get: (key: string) => request(() => staged.get(key)),
      getAllKeys: (range?: { lower: string; upper: string }) => request(() => sorted(range)),
      getAll: (range?: { lower: string; upper: string }) => request(() => sorted(range).map((key) => staged.get(key))),
      put(value: unknown, key: string) {
        const copy = structuredClone(value);
        return request(() => void staged.set(key, copy));
      },
      delete: (key: string) =>
        request(() => {
          if (key === state.failDelete) throw new DOMException("cannot delete", "UnknownError");
          staged.delete(key);
        }),
    };
    return started;
  }
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
  vi.stubGlobal("indexedDB", {
    open() {
      const database = {
        closed: false,
        onclose: undefined as (() => void) | undefined,
        onversionchange: undefined as (() => void) | undefined,
        close() {
          database.closed = true;
        },
        createObjectStore: () => undefined,
        transaction() {
          if (database.closed) throw new DOMException("closed", "InvalidStateError");
          return transaction();
        },
      };
      state.opened.push(database);
      const request: { result: unknown; onsuccess?: () => void; onupgradeneeded?: () => void } = { result: database };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  return state;
}

let store: typeof import("../src/lib/site/device-store.ts");
beforeEach(async () => {
  vi.resetModules();
  store = await import("../src/lib/site/device-store.ts");
});
afterEach(() => vi.unstubAllGlobals());

it("keeps one connection, and opens another once the browser closes it or another tab upgrades", async () => {
  const idb = fakeIndexedDB();
  await store.putRecord("a", 1);
  expect(await store.getRecord("a")).toBe(1);
  expect(idb.opened).toHaveLength(1);
  // The browser closed it (its data cleared, say), and said so.
  idb.opened[0]!.closed = true;
  idb.opened[0]!.onclose?.();
  expect(await store.getRecord("a")).toBe(1);
  expect(idb.opened).toHaveLength(2);
  // Another tab opens a newer version: this one lets its connection go.
  idb.opened[1]!.onversionchange?.();
  expect(idb.opened[1]!.closed).toBe(true);
  expect(await store.getRecord("a")).toBe(1);
  expect(idb.opened).toHaveLength(3);
  // Closed without a word: the transaction cannot start, and a new connection takes it.
  idb.opened[2]!.closed = true;
  expect(await store.getRecord("a")).toBe(1);
  expect(idb.opened).toHaveLength(4);
});

it("passes the error on when a value cannot be stored, with nothing written", async () => {
  const idb = fakeIndexedDB();
  await expect(store.putRecord("key", { value: () => undefined })).rejects.toMatchObject({ name: "DataCloneError" });
  expect(idb.data.has("key")).toBe(false);
});

it("deletes several records in one transaction: all of them, or none", async () => {
  const idb = fakeIndexedDB();
  for (const key of ["a", "b", "c"]) await store.putRecord(key, key);
  const before = idb.transactions;
  await store.deleteRecords(["a", "b"]);
  expect(idb.transactions).toBe(before + 1);
  expect([...idb.data.keys()]).toEqual(["c"]);
  for (const key of ["a", "b"]) await store.putRecord(key, key);
  idb.failDelete = "b";
  await expect(store.deleteRecords(["a", "b", "c"])).rejects.toMatchObject({ name: "UnknownError" });
  expect([...idb.data.keys()].sort()).toEqual(["a", "b", "c"]);
});

it("lists the records under a prefix in key order, from one reading", async () => {
  fakeIndexedDB();
  for (const key of ["t:b", "t:a", "u:a"]) await store.putRecord(key, key.toUpperCase());
  expect(await store.getRecords("t:")).toEqual([
    { key: "t:a", value: "T:A" },
    { key: "t:b", value: "T:B" },
  ]);
});

it("seals under one holding key, made by the first writer, and opens only what it sealed under that key", async () => {
  const idb = fakeIndexedDB();
  const [first, second] = await Promise.all([store.seal("k", { a: 1 }), store.seal("k", { a: 2 })]);
  expect(idb.data.get(store.HOLDING_KEY)).toBeInstanceOf(CryptoKey);
  expect(await store.unseal("k", first)).toEqual({ a: 1 });
  expect(await store.unseal("k", second)).toEqual({ a: 2 });
  // Bound to its key: the same bytes under another key do not open.
  expect(await store.unseal("other", first)).toBeUndefined();
  expect(await store.unseal("k", "not sealed")).toBeUndefined();
});

it("reads the holding key once per connection, and again on a new one, where a cleared store makes another", async () => {
  const idb = fakeIndexedDB();
  await store.seal("k", { a: 1 });
  const before = idb.transactions;
  await store.seal("k", { a: 2 });
  await store.unseal("k", await store.seal("k", { a: 3 }));
  expect(idb.transactions).toBe(before);
  // The site's data cleared: the connection closes, and the next seal does not reuse the forgotten key.
  idb.data.clear();
  idb.opened[0]!.closed = true;
  idb.opened[0]!.onclose?.();
  const sealed = await store.seal("k", { a: 4 });
  expect(idb.data.get(store.HOLDING_KEY)).toBeInstanceOf(CryptoKey);
  expect(await store.unseal("k", sealed)).toEqual({ a: 4 });
});
