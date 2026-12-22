// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { randomBytes, toBase64Url, toHex } from "@petitions/crypto";
const device = vi.hoisted(() => new Map<string, unknown>());
/** What a listing still shows for a key, when it was read before another tab's write. */
const listedEarlier = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => {
  const store = (await import("./device-memory.ts")).memoryDeviceStore(device);
  return {
    ...store,
    getRecords: async (prefix: string) =>
      (await store.getRecords(prefix)).map(({ key, value }) => ({ key, value: listedEarlier.get(key) ?? value })),
  };
});
// The site's window after a signature, as the page's data gives it.
vi.mock("../src/lib/site/page.ts", async (original) => ({
  ...(await original<object>()),
  loadedPageData: () => ({ identifiedWindowHours: 6 }),
}));
// Every table, as on a page that sweeps.
import { useAllDeviceTables } from "../src/pages/all-device-tables.ts";
import type { UnlockedAccount } from "../src/lib/account/index.ts";
import {
  adoptGuestReceipt,
  knownReceipts,
  sealReceiptCapsule,
  rememberReceiptOnDevice,
  startAttempt,
  syncReceipts,
  type Receipt,
} from "../src/lib/signing/state.ts";
import { fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { sweepDevicePrivacy } from "../src/lib/site/retention.ts";
useAllDeviceTables();
const unlocked = { accountId: "account", amk: randomBytes(32) } as UnlockedAccount;
const receipt: Receipt = {
  accountId: "account",
  petitionId: "petition",
  slug: "secret-petition",
  title: "Private title",
  versionHash: "00",
  ciphertextHash: toHex(randomBytes(32)),
  day: "2026-10-28",
  route: "email",
  status: "received",
};
beforeEach(() => {
  device.clear();
  listedEarlier.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  useTransport(fetchTransport);
});
it("keeps no public-code join or readable title in new receipt/attempt storage", async () => {
  await startAttempt(unlocked, receipt);
  await rememberReceiptOnDevice(await sealReceiptCapsule(unlocked, receipt));
  expect(JSON.stringify([...device])).not.toContain(receipt.ciphertextHash);
  expect(JSON.stringify([...device])).not.toContain(receipt.title);
  expect(await knownReceipts(unlocked)).toHaveLength(1);
  await expect(knownReceipts({ ...unlocked, amk: randomBytes(32) })).rejects.toThrow();
});
it("reads the other attempts when one stored entry no longer opens", async () => {
  await startAttempt(unlocked, receipt);
  await startAttempt(unlocked, { ...receipt, petitionId: "other", ciphertextHash: toHex(randomBytes(32)) });
  const history = device.get("attempts:account") as { entries: { data: string }[] };
  // Sealed under another key, or damaged: it does not open.
  history.entries[0]!.data = toBase64Url(randomBytes(600));
  expect((await knownReceipts(unlocked)).map((kept) => kept.petitionId)).toEqual(["other"]);
});
it("drops a history entry of another shape instead of stopping the sweep", async () => {
  const kept = { expiresAt: Date.now() + 86_400_000, data: "sealed" };
  device.set("attempts:account", { version: 1, entries: [null, "text", { expiresAt: "soon" }, kept] });
  device.set("pending:old", { createdAt: Date.now() - 4 * 86_400_000 });
  await sweepDevicePrivacy();
  expect(device.get("attempts:account")).toEqual({ version: 1, entries: [kept] });
  expect(device.has("pending:old")).toBe(false);
});
it("expires local history without deleting the server backup or refreshing its age on restore", async () => {
  const server = new Map<string, { data: string; revision: number }>();
  useTransport({
    async request(path, init) {
      if (init.method === "GET") return server.get(path) ?? { data: null, revision: null };
      if (init.method === "PUT") {
        const b = init.body as { data: string };
        const revision = (server.get(path)?.revision ?? 0) + 1;
        server.set(path, { data: b.data, revision });
        return { revision };
      }
      return {};
    },
  });
  await startAttempt(unlocked, receipt);
  await syncReceipts(unlocked);
  const backup = server.get("/api/account/blobs/vault/receipts")!.data;
  vi.setSystemTime(new Date("2026-11-04T00:00:00Z"));
  await sweepDevicePrivacy();
  expect(await knownReceipts(unlocked)).toEqual([]);
  expect(server.get("/api/account/blobs/vault/receipts")!.data).toBe(backup);
  // Explicit account check-in may show old backup history in memory; it does not persist it again.
  expect(await syncReceipts(unlocked)).toHaveLength(1);
  expect(await knownReceipts(unlocked)).toEqual([]);
});
it("sweeps a history from what is stored now, keeping an attempt another tab added meanwhile", async () => {
  await startAttempt(unlocked, receipt);
  const key = "attempts:account";
  const listed = structuredClone(device.get(key));
  // Days later the first attempt has expired. This tab's sweep lists the history, and before it writes,
  // another tab starts an attempt.
  vi.setSystemTime(new Date("2026-11-04T00:00:00Z"));
  listedEarlier.set(key, listed);
  await startAttempt(unlocked, {
    ...receipt,
    petitionId: "other",
    ciphertextHash: toHex(randomBytes(32)),
    day: "2026-11-04",
  });
  await sweepDevicePrivacy();
  expect((await knownReceipts(unlocked)).map(({ petitionId }) => petitionId)).toEqual(["other"]);
});

it("forgets the last signature's time once the privacy window after it has passed", async () => {
  device.set("last-signature", Date.now() - 3_600_000);
  await sweepDevicePrivacy();
  expect(device.has("last-signature")).toBe(true);
  vi.setSystemTime(new Date("2026-10-28T18:00:00Z"));
  await sweepDevicePrivacy();
  expect(device.has("last-signature")).toBe(false);
});

it("forgets on which day an account filed reports a week later", async () => {
  device.set("report-slot:account", { day: "2026-10-28", next: 2 });
  await sweepDevicePrivacy();
  expect(device.has("report-slot:account")).toBe(true);
  vi.setSystemTime(new Date("2026-11-05T00:00:00Z"));
  await sweepDevicePrivacy();
  expect(device.has("report-slot:account")).toBe(false);
});

it("keeps completion receipts under opaque envelope keys until account use", async () => {
  await rememberReceiptOnDevice(await sealReceiptCapsule(unlocked, receipt));
  await sweepDevicePrivacy();
  expect([...device.keys()].join()).not.toContain(receipt.ciphertextHash);
  expect(await knownReceipts(unlocked)).toHaveLength(1);
  expect(JSON.stringify([...device])).not.toContain(receipt.title);
});

it("keeps an adopted guest receipt for the guest's lifetime, through the vault, then drops its secret", async () => {
  const server = new Map<string, { data: string; revision: number }>();
  useTransport({
    async request(path, init) {
      if (init.method === "GET") return server.get(path) ?? { data: null, revision: null };
      const revision = (server.get(path)?.revision ?? 0) + 1;
      server.set(path, { data: (init.body as { data: string }).data, revision });
      return { revision };
    },
  });
  const expiresAt = Date.parse("2027-04-26T00:00:00Z");
  const guest = {
    ...receipt,
    secret: "c2VjcmV0LXdpdGhkcmF3YWw",
    pendingId: "pending-0000000001",
    status: "received" as const,
  };
  await adoptGuestReceipt(unlocked, guest, expiresAt);
  expect(JSON.stringify([...device])).not.toContain(guest.secret);
  const [adopted] = await knownReceipts(unlocked);
  expect(adopted).toMatchObject({ ciphertextHash: guest.ciphertextHash, guest: { secret: guest.secret, expiresAt } });

  // Past the usual week, still known here and after a check-in.
  vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
  await sweepDevicePrivacy();
  expect(await knownReceipts(unlocked)).toHaveLength(1);
  await syncReceipts(unlocked);
  expect((await knownReceipts(unlocked))[0]?.guest?.secret).toBe(guest.secret);

  // After its lifetime the vault keeps the signature but not its secret.
  vi.setSystemTime(new Date("2027-05-01T00:00:00Z"));
  const vault = await syncReceipts(unlocked);
  expect(vault).toHaveLength(1);
  expect(vault[0]).not.toHaveProperty("guest");
  expect(await knownReceipts(unlocked)).toEqual([]);
});
