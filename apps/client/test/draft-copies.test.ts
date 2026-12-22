// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, expect, it, vi } from "vitest";
import { randomBytes } from "@petitions/crypto";
import type { UnlockedAccount } from "../src/lib/account/index.ts";

const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));
const { useTransport } = await import("../src/lib/site/api.ts");
const { DraftStore } = await import("../src/lib/petitions/drafts.ts");

const account = { accountId: "account", amk: randomBytes(32) } as unknown as UnlockedAccount;
type Draft = { petitionId: string; title: string };
beforeEach(() => {
  store.clear();
  // Offline: every upload fails, so only the browser's copies are written.
  useTransport({
    async request() {
      throw new Error("offline");
    },
  });
});

it("lists the readable copies and counts the one that cannot be read", async () => {
  const drafts = new DraftStore<Draft>(account);
  await drafts.save({ petitionId: "p", title: "kept" }, () => undefined).catch(() => undefined);
  store.set("draft:account:q:broken", { blob: "not a ciphertext", revision: null, updatedAt: Date.now() });
  const { copies, unreadable } = await drafts.listLocalCopies();
  expect(copies.map((copy) => copy.draft.title)).toEqual(["kept"]);
  expect(unreadable).toBe(1);
});

it("keeps the copy being edited when another copy of the same petition is opened and saved", async () => {
  const editing = new DraftStore<Draft>(account);
  await editing.save({ petitionId: "p", title: "newer, not synced" }, () => undefined).catch(() => undefined);
  // The picker opens an older copy of the same petition in this tab: a new store for it.
  const opened = new DraftStore<Draft>(account);
  await opened.save({ petitionId: "p", title: "older, opened" }, () => undefined).catch(() => undefined);
  const titles = (await opened.listLocalCopies()).copies.map((copy) => copy.draft.title).sort();
  expect(titles).toEqual(["newer, not synced", "older, opened"]);
});

it("opens a draft only under its own petition, on this device and from the account", async () => {
  const drafts = new DraftStore<Draft>(account);
  await drafts.save({ petitionId: "p", title: "kept" }, () => undefined).catch(() => undefined);
  const [key, copy] = [...store].find(([key]) => key.startsWith("draft:account:p:"))!;
  // The same copy filed under another petition is not read as that petition's.
  store.set(key.replace(":p:", ":q:"), copy);
  expect(await drafts.listLocalCopies()).toMatchObject({ copies: [{ draft: { title: "kept" } }], unreadable: 1 });
  const { blob } = copy as { blob: string };
  useTransport({ request: () => Promise.resolve({ data: blob, revision: 1 }) });
  expect((await drafts.remote("p")).draft).toEqual({ petitionId: "p", title: "kept" });
  await expect(drafts.remote("q")).rejects.toThrow();
});

it("knows its own copy in the account after a lost answer, however many copies it saved offline since", async () => {
  const { ApiError } = await import("../src/lib/site/api.ts");
  const held: { data: string | null; revision: number } = { data: null, revision: 0 };
  let answer: "lost" | "offline" | "online" = "lost";
  useTransport({
    async request(_path, init) {
      if (answer === "offline") throw new ApiError("network", "", 0);
      if (init.method === "GET") return { data: held.data, revision: held.revision };
      const body = init.body as { data: string; revision: number | null };
      if ((body.revision ?? 0) !== held.revision) throw new ApiError("blob-conflict", "", 409);
      Object.assign(held, { data: body.data, revision: held.revision + 1 });
      if (answer === "lost") throw new ApiError("network", "", 0);
      return { revision: held.revision };
    },
  });
  const drafts = new DraftStore<Draft>(account);
  await drafts.save({ petitionId: "p", title: "sent, answer lost" }, () => undefined).catch(() => undefined);
  answer = "offline";
  for (let edit = 0; edit < 40; edit++)
    await drafts.save({ petitionId: "p", title: `offline ${edit}` }, () => undefined).catch(() => undefined);
  answer = "online";
  const states: string[] = [];
  await drafts.save({ petitionId: "p", title: "back online" }, (state) => void states.push(state));
  expect(states).toEqual(["local", "synced"]);
});
