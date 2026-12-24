// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomBytes } from "@petitions/crypto";
const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
// The account page's saved-details part, without a browser: elements are plain objects, the summary's rows
// are read from what it was given.
const nodes = vi.hoisted(() => new Map<string, { children: unknown[] }>());
vi.mock("../src/lib/site/dom.ts", () => {
  const node = () => ({
    children: [] as unknown[],
    dataset: {},
    // Every form is closed.
    classList: { contains: () => true },
    append() {},
    addEventListener() {},
    replaceChildren(...children: unknown[]) {
      this.children = children;
    },
  });
  return {
    byId: (id: string) => nodes.get(id) ?? nodes.set(id, node()).get(id),
    element: (tag: string, _attributes: unknown, ...children: unknown[]) => ({ ...node(), tag, children }),
    hide() {},
    show() {},
    status() {},
  };
});
vi.mock("../src/lib/site/page.ts", () => ({
  readPageData: () => ({
    data: { catalog: [{ id: "fullName", type: "text" }], identifiedWindowHours: 6 },
    t: { t: (key: string) => key },
  }),
}));
vi.mock("../src/lib/signing/record-form.ts", () => ({ drawRecord() {} }));
vi.mock("../src/lib/site/load-area-picker.ts", () => ({}));
import type { UnlockedAccount } from "../src/lib/account/index.ts";
import {
  deleteSavedDetails,
  loadSavedDetails,
  queueSavedDetails,
  readVault,
  savedDetailsOnDevice,
  savedDetailsPending,
  storeSavedDetails,
  updateVault,
} from "../src/lib/account/vault.ts";
import { syncReceipts } from "../src/lib/signing/state.ts";
import { ApiError, fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { setUnlocked } from "../src/pages/account/context.ts";
import { renderSaved } from "../src/pages/account/saved-details.ts";

const DETAILS = "/api/account/blobs/vault/details";
const unlocked = { accountId: "account", amk: randomBytes(32) } as UnlockedAccount;
const other = { accountId: "other", amk: randomBytes(32) } as UnlockedAccount;
/** The details the vault holds now, if any. */
const vaultDetails = async () => (await loadSavedDetails(unlocked)).details ?? undefined;
/** Runs `work` as another device of the same account: this device's storage is set aside meanwhile. */
async function onAnotherDevice(work: () => Promise<void>): Promise<void> {
  const here = new Map(device);
  device.clear();
  try {
    await work();
  } finally {
    device.clear();
    for (const [key, value] of here) device.set(key, value);
  }
}

/**
 * The account's blob store, with every request recorded; `failPut` refuses writes to one path, `onPut` runs
 * while a write is on its way.
 */
function vaultServer(options: { failPut?: string; onPut?: (path: string) => Promise<void> } = {}) {
  const blobs = new Map<string, { data: string; revision: number }>();
  const requests: string[] = [];
  useTransport({
    async request(path, init) {
      requests.push(`${init.method} ${path}`);
      if (init.method === "GET") return blobs.get(path) ?? { data: null, revision: null };
      if (init.method === "PUT") {
        if (path === options.failPut) throw new ApiError("network", "", 0);
        await options.onPut?.(path);
        const revision = (blobs.get(path)?.revision ?? 0) + 1;
        blobs.set(path, { data: (init.body as { data: string }).data, revision });
        return { revision };
      }
      if (init.method === "DELETE") blobs.delete(path);
      return {};
    },
  });
  return { blobs, requests };
}

beforeEach(() => device.clear());
afterEach(() => useTransport(fetchTransport));

it("stores the details in the vault, encrypted, and keeps this device's copy", async () => {
  const server = vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  expect(server.blobs.get(DETAILS)!.data).not.toContain("Ana Lopes");
  expect(await vaultDetails()).toEqual({ fullName: "Ana Lopes" });
  // The signing page reads the copy without asking the site.
  server.requests.length = 0;
  expect(await savedDetailsOnDevice(unlocked.accountId)).toEqual({ fullName: "Ana Lopes" });
  expect(server.requests).toEqual([]);
  // Another account on the same device sees nothing of it.
  expect(await savedDetailsOnDevice(other.accountId)).toBeUndefined();
});

it("refuses a vault record the site serves under another record's id", async () => {
  const server = vaultServer();
  await updateVault(unlocked, "passkey-names", () => ({ credential: "Phone" }));
  expect(await readVault(unlocked, "passkey-names")).toEqual({ credential: "Phone" });
  server.blobs.set(DETAILS, server.blobs.get("/api/account/blobs/vault/passkey-names")!);
  await expect(readVault(unlocked, "details")).rejects.toThrow();
});

it("keeps details from a signature on the device only, preferred until the check-in carries them", async () => {
  const server = vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  server.requests.length = 0;
  await queueSavedDetails(unlocked.accountId, { fullName: "Ana Maria Lopes" });
  // Nothing is sent next to the signature.
  expect(server.requests).toEqual([]);
  expect(await savedDetailsPending(unlocked.accountId)).toEqual({ fullName: "Ana Maria Lopes" });
  expect(await savedDetailsOnDevice(unlocked.accountId)).toEqual({ fullName: "Ana Maria Lopes" });
  expect(await vaultDetails()).toEqual({ fullName: "Ana Lopes" });

  await syncReceipts(unlocked);
  expect(server.requests).toContain(`PUT ${DETAILS}`);
  expect(await vaultDetails()).toEqual({ fullName: "Ana Maria Lopes" });
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
  expect(await savedDetailsOnDevice(unlocked.accountId)).toEqual({ fullName: "Ana Maria Lopes" });

  // With nothing waiting, a later check-in leaves the details alone.
  server.requests.length = 0;
  await syncReceipts(unlocked);
  expect(server.requests).not.toContain(`PUT ${DETAILS}`);
});

it("keeps the waiting details when the vault write fails, for the next check-in", async () => {
  vaultServer({ failPut: DETAILS });
  await queueSavedDetails(unlocked.accountId, { fullName: "Rui Costa" });
  await expect(syncReceipts(unlocked)).rejects.toThrow();
  expect(await savedDetailsPending(unlocked.accountId)).toEqual({ fullName: "Rui Costa" });
  vaultServer();
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toEqual({ fullName: "Rui Costa" });
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
});

it("keeps details kept while the check-in was writing older ones, for the next check-in", async () => {
  let newer = false;
  vaultServer({
    onPut: async (path) => {
      if (path !== DETAILS || newer) return;
      newer = true;
      await queueSavedDetails(unlocked.accountId, { fullName: "Rui Manuel Costa" });
    },
  });
  await queueSavedDetails(unlocked.accountId, { fullName: "Rui Costa" });
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toEqual({ fullName: "Rui Costa" });
  expect(await savedDetailsPending(unlocked.accountId)).toEqual({ fullName: "Rui Manuel Costa" });
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toEqual({ fullName: "Rui Manuel Costa" });
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
});

it("deletes the details everywhere: the vault, the device copy and anything still waiting", async () => {
  // Another account on this device, with its own vault.
  vaultServer();
  await storeSavedDetails(other, { fullName: "Outra Pessoa" });
  const server = vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  await queueSavedDetails(unlocked.accountId, { fullName: "Ana Maria Lopes" });
  await deleteSavedDetails(unlocked);
  // The vault keeps only when they were deleted.
  expect(server.requests.at(-1)).toBe(`PUT ${DETAILS}`);
  expect(await vaultDetails()).toBeUndefined();
  expect(await savedDetailsOnDevice(unlocked.accountId)).toBeUndefined();
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
  // What stays on this device for the account is the deletion's revision, with no details.
  const accountKeys = [...device.keys()].filter((key) => key.endsWith(":account") || key.includes(":account:"));
  expect(accountKeys).toEqual(["account-view:account:saved-details"]);
  expect(device.get("account-view:account:saved-details")).toMatchObject({ value: { details: null } });
  // A check-in afterwards does not bring them back.
  server.requests.length = 0;
  await syncReceipts(unlocked);
  expect(server.requests).not.toContain(`PUT ${DETAILS}`);
  expect(await vaultDetails()).toBeUndefined();
  expect(await savedDetailsOnDevice(unlocked.accountId)).toBeUndefined();
  // The other account's copy is untouched.
  expect(await savedDetailsOnDevice(other.accountId)).toEqual({ fullName: "Outra Pessoa" });
});

it("does not bring back details a check-in read just before they were deleted on this device", async () => {
  vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  await queueSavedDetails(unlocked.accountId, { fullName: "Ana Maria Lopes" });
  // The account page deletes while the check-in is on its way to the vault with what was waiting.
  let deletion: Promise<void> | undefined;
  vaultServer({
    onPut: async (path) => {
      if (path === DETAILS) deletion ??= deleteSavedDetails(unlocked);
    },
  });
  await syncReceipts(unlocked);
  await deletion;
  expect(await vaultDetails()).toBeUndefined();
  expect(await savedDetailsOnDevice(unlocked.accountId)).toBeUndefined();
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
});

it("drops details kept before another device deleted them, and keeps those kept after", async () => {
  vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  await queueSavedDetails(unlocked.accountId, { fullName: "Ana Maria Lopes" });
  // Another device deletes them afterwards.
  await onAnotherDevice(() => deleteSavedDetails(unlocked));
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toBeUndefined();
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
  expect(await savedDetailsOnDevice(unlocked.accountId)).toBeUndefined();
  // This device now knows of the deletion: details kept after it are new, and go to the vault.
  await queueSavedDetails(unlocked.accountId, { fullName: "Rui Costa" });
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toEqual({ fullName: "Rui Costa" });
});

it("orders a deletion and details kept while signing by the vault's revisions, not the devices' clocks", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.now();
    vaultServer();
    await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
    // This device's clock is an hour ahead: it keeps details, and later another device, whose clock is
    // right, deletes them. The deletion comes after, though its time reads earlier.
    vi.setSystemTime(start + 3_600_000);
    await queueSavedDetails(unlocked.accountId, { fullName: "Ana Maria Lopes" });
    vi.setSystemTime(start + 60_000);
    await onAnotherDevice(() => deleteSavedDetails(unlocked));
    await syncReceipts(unlocked);
    expect(await vaultDetails()).toBeUndefined();

    // The other way round: the deleting device's clock is an hour ahead, and this one, which has seen the
    // deletion, keeps details after it. They are newer, though their time reads earlier.
    vi.setSystemTime(start + 7_200_000);
    await onAnotherDevice(() => deleteSavedDetails(unlocked));
    vi.setSystemTime(start + 120_000);
    setUnlocked(unlocked);
    await renderSaved();
    await queueSavedDetails(unlocked.accountId, { fullName: "Rui Costa" });
    await syncReceipts(unlocked);
    expect(await vaultDetails()).toEqual({ fullName: "Rui Costa" });
  } finally {
    vi.useRealTimers();
  }
});

it("counts a deletion as later than details kept on a device that had no copy of the record", async () => {
  vaultServer();
  await queueSavedDetails(unlocked.accountId, { fullName: "Ana Lopes" });
  await updateVault(unlocked, "details", () => ({ kind: "deleted" }));
  await syncReceipts(unlocked);
  expect(await vaultDetails()).toBeUndefined();
  expect(await savedDetailsPending(unlocked.accountId)).toBeUndefined();
});

it("keeps showing this device's copy when the account page cannot read the vault, and caches nothing", async () => {
  vaultServer();
  await storeSavedDetails(unlocked, { fullName: "Ana Lopes" });
  const copy = device.get("account-view:account:saved-details");
  useTransport({
    async request() {
      throw new ApiError("network", "", 0);
    },
  });
  setUnlocked(unlocked);
  await renderSaved();
  expect(device.get("account-view:account:saved-details")).toEqual(copy);
  expect(await savedDetailsOnDevice(unlocked.accountId)).toEqual({ fullName: "Ana Lopes" });
  const rows = nodes.get("saved-summary")!.children as { tag: string; children: unknown[] }[];
  expect(rows.find((row) => row.tag === "dd")?.children).toEqual(["Ana Lopes"]);
});
