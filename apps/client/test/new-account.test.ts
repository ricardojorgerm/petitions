// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A new account whose first keyring write is lost is finished by the next try, not made a second time. */
import { expect, it, vi } from "vitest";

const device = vi.hoisted(() => new Map<string, unknown>());
const site = vi.hoisted(() => ({ registered: 0, writes: 0, failNextWrite: true }));
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
vi.mock("../src/lib/account/passkeys.ts", () => ({
  registerPasskey: async () => {
    site.registered++;
    const snapshot = { accountId: "account", credentialId: "passkey", credentialPublicKey: null };
    return { snapshot: { ...snapshot, encryptedKeyring: null, wrap: null, revision: 0 }, prfOutput: undefined };
  },
}));
vi.mock("../src/lib/account/keyring.ts", () => ({
  putKeyring: async () => {
    site.writes++;
    if (site.failNextWrite) {
      site.failNextWrite = false;
      throw new Error("network");
    }
    return 1;
  },
}));
vi.mock("../src/lib/account/recovery.ts", () => ({
  recoveryMaterial: async () => ({ recoveryCode: "code", recovery: {} }),
}));
const tab = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (key: string) => tab.get(key) ?? null,
  setItem: (key: string, value: string) => void tab.set(key, value),
  removeItem: (key: string) => void tab.delete(key),
});

const { createAccount } = await import("../src/lib/account/index.ts");

it("writes the keyring of the passkey already made when the first write was lost", async () => {
  await expect(createAccount()).rejects.toThrow("network");
  const account = await createAccount();
  expect(site.registered).toBe(1);
  expect(site.writes).toBe(2);
  expect(account.unlocked.accountId).toBe("account");
  expect(account.recoveryCode).toBe("code");
});
