// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";
import { newKeyring, randomBytes } from "@petitions/crypto";

const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
const tab = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (key: string) => tab.get(key) ?? null,
  setItem: (key: string, value: string) => void tab.set(key, value),
  removeItem: (key: string) => void tab.delete(key),
});

const { cacheUnlocked, cachedUnlocked, forgetUnlocked } = await import("../src/lib/account/device.ts");

const unlockedState = () => ({
  accountId: "account",
  unlockedWith: { kind: "passkey" as const, credentialId: "passkey", credentialPublicKey: null },
  amk: randomBytes(32),
  keyring: newKeyring(),
  prfWrapped: true,
});

it("keeps no state unlocked before the tab's last sign-out", async () => {
  const before = unlockedState();
  await cacheUnlocked(before);
  expect((await cachedUnlocked())?.accountId).toBe("account");

  // Another tab signs out; this tab hears it, then a write that began before it finishes.
  await forgetUnlocked();
  await cacheUnlocked(before);
  expect(await cachedUnlocked()).toBeUndefined();
  expect(tab.size).toBe(0);

  // Signing in again afterwards is kept.
  await cacheUnlocked(unlockedState());
  expect((await cachedUnlocked())?.accountId).toBe("account");
});

it("keeps nothing of a state whose sealing a sign-out overtook", async () => {
  const caching = cacheUnlocked(unlockedState());
  await forgetUnlocked();
  await caching;
  expect(await cachedUnlocked()).toBeUndefined();
  expect(tab.size).toBe(0);
});
