// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Forgetting a deleted account on this device: every record of the account goes, in every table, and no other. */
import { expect, it, vi } from "vitest";
const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
// Every table, as on the account page.
import { useAllDeviceTables } from "../src/pages/all-device-tables.ts";
import { encryptBlob, LABELS, randomBytes, toBase64Url } from "@petitions/crypto";
import { forgetOnDevice, type UnlockedAccount } from "../src/lib/account/index.ts";
useAllDeviceTables();

it("erases every record kept for a deleted account, and leaves another account's alone", async () => {
  const mine = "A".repeat(43);
  const other = "B".repeat(43);
  // Named by the account: whatever they hold, they go by their id.
  const named = ["amk", "device-account", "saved-details-pending", "report-slot", "attempts", "last-backup"];
  for (const account of [mine, other]) {
    for (const name of named) device.set(`${name}:${account}`, {});
    device.set(`account-view:${account}:role`, { value: {}, at: 0 });
    device.set(`account-view:${account}:moderation-0c3d`, { value: {}, at: 0 });
    device.set(`draft:${account}:one:writer`, {});
    device.set(`wallet:${account}:2026-11-23`, new Uint8Array(8));
    // Told by what they hold: the account they name.
    device.set(`private-envelope:${account}`, { accountId: account, data: "", expiresAt: Date.now() + 1000 });
  }
  // A ticket is a bearer pass kept for no account by name: without the account's key it is not this account's.
  device.set("wallet-item:1", { sealed: new Uint8Array(8), expiresAt: Date.now() + 1000 });
  // This browser's own records stay.
  device.set("device-id", "device");
  device.set("last-identified", Date.now());
  await forgetOnDevice(mine);
  const left = [...device.keys()];
  expect(left.filter((key) => key.includes(mine))).toEqual([]);
  expect(left.filter((key) => key.includes(other))).toHaveLength(named.length + 5);
  expect(left).toEqual(expect.arrayContaining(["wallet-item:1", "device-id", "last-identified"]));
});

it("erases an attempt's kept body only under the account's own key, which alone tells it is the account's", async () => {
  device.clear();
  const mine = { accountId: "mine", amk: randomBytes(32), keyring: { identitySecret: "s" } } as UnlockedAccount;
  const body = async (account: Pick<UnlockedAccount, "accountId" | "amk">) => ({
    data: toBase64Url(await encryptBlob(account.amk, LABELS.vault, account.accountId, { body: 1 })),
    expiresAt: Date.now() + 60_000,
  });
  device.set("retry-private:01", await body(mine));
  device.set("retry-private:02", await body({ accountId: "other", amk: randomBytes(32) }));
  await forgetOnDevice(mine.accountId);
  // Without the key, nothing tells whose it is: it waits for its expiry.
  expect(device.has("retry-private:01")).toBe(true);
  await forgetOnDevice(mine.accountId, mine);
  expect([...device.keys()]).toEqual(["retry-private:02"]);
});
