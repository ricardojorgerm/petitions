// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptKeyring, encryptKeyring, fromBase64Url, newKeyring, randomBytes, toBase64Url } from "@petitions/crypto";

// The device store is IndexedDB in the browser; here it is a map, sealed values kept as they are.
const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
// The page this runs on gives each account three slots.
vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => ({ ticketSlots: 3 }) }));
// The passkey the person answers a prompt with, without PRF.
const tab = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (key: string) => tab.get(key) ?? null,
  setItem: (key: string, value: string) => void tab.set(key, value),
  removeItem: (key: string) => void tab.delete(key),
});
const answering = vi.hoisted(() => ({ credentialId: "" }));
vi.mock("../src/lib/account/webauthn.ts", () => ({
  getAssertion: async () => ({ response: { id: answering.credentialId }, prfOutput: undefined }),
}));
vi.mock("../src/lib/site/layered-keys-worker-client.ts", () => ({
  keyringWriteKeyInWorker: async () => new Uint8Array(32),
  signKeyringWriteInWorker: async () => new Uint8Array(64),
}));

const { useTransport } = await import("../src/lib/site/api.ts");
const { updateKeyring } = await import("../src/lib/account/index.ts");
const { findDeviceSlot, claimDeviceSlot } = await import("../src/lib/account/slots.ts");
const { hasDeviceCopy, refreshDeviceCopy, rememberOnDevice, unlockOnDevice, localMasterKeys, signOut } =
  await import("../src/lib/account/device.ts");
const { removePasskey } = await import("../src/lib/account/passkeys.ts");

describe("the device's copy of the keyring follows every keyring write", () => {
  const accountId = "account";
  const amk = randomBytes(32);
  const keyring = newKeyring();
  let server: { encryptedKeyring: string; revision: number };

  beforeEach(async () => {
    device.clear();
    server = { encryptedKeyring: toBase64Url(await encryptKeyring(amk, accountId, keyring)), revision: 1 };
    useTransport({
      async request(path, init) {
        if (init.method === "GET" && path === "/api/account/keyring") return server;
        if (init.method === "PUT" && path === "/api/account/keyring") {
          const body = init.body as { encryptedKeyring?: string };
          if (body.encryptedKeyring)
            server = { encryptedKeyring: body.encryptedKeyring, revision: server.revision + 1 };
          return { revision: server.revision };
        }
        throw new Error(`unexpected ${init.method} ${path}`);
      },
    });
  });

  const unlocked = () =>
    ({
      accountId,
      amk,
      keyring: structuredClone(keyring),
      unlockedWith: { kind: "passkey", credentialId: "passkey", credentialPublicKey: null },
    }) as never;
  const takeThisDevice = (current: typeof keyring) => {
    claimDeviceSlot(current, "this-device", 3, Date.now());
    return current;
  };

  it("a slot taken at sign-in is in the device copy, with its wraps kept, for the next local unlock", async () => {
    device.set(`device-account:${accountId}`, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: server.revision,
      wraps: { passkey: "wrapped" },
      credentialPublicKeys: { passkey: null },
    });
    await updateKeyring(unlocked(), takeThisDevice);
    const copy = device.get(`device-account:${accountId}`) as { encryptedKeyring: string; wraps: unknown };
    const onDevice = await decryptKeyring(amk, accountId, fromBase64Url(copy.encryptedKeyring));
    expect(findDeviceSlot(onDevice, "this-device")).toBe(0);
    expect(copy.wraps).toEqual({ passkey: "wrapped" });
    expect(onDevice).toEqual(await decryptKeyring(amk, accountId, fromBase64Url(server.encryptedKeyring)));
  });

  it("keeps both passkeys' wraps when two tabs remember them at once", async () => {
    await Promise.all([
      rememberOnDevice(
        {
          ...(unlocked() as object),
          unlockedWith: { kind: "passkey", credentialId: "first", credentialPublicKey: null },
        } as never,
        "wrap-1",
      ),
      rememberOnDevice(
        {
          ...(unlocked() as object),
          unlockedWith: { kind: "passkey", credentialId: "second", credentialPublicKey: null },
        } as never,
        "wrap-2",
      ),
    ]);
    const copy = device.get(`device-account:${accountId}`) as { wraps: unknown };
    expect(copy.wraps).toEqual({ first: "wrap-1", second: "wrap-2" });
  });

  it("keeps the later revision's keyring when two writes' answers arrive in the other order", async () => {
    const copyKey = `device-account:${accountId}`;
    device.set(copyKey, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: 1,
      wraps: { passkey: "wrapped" },
      credentialPublicKeys: { passkey: null },
    });
    const later = structuredClone(keyring);
    takeThisDevice(later);
    await refreshDeviceCopy({ ...(unlocked() as object), keyring: later } as never, 3);
    await refreshDeviceCopy(unlocked(), 2);
    // A sign-in that read the keyring at revision 2 brings its wrap, not its keyring.
    await rememberOnDevice(
      {
        ...(unlocked() as object),
        unlockedWith: { kind: "passkey", credentialId: "other", credentialPublicKey: null },
      } as never,
      "wrap-2",
      2,
    );
    const copy = device.get(copyKey) as { encryptedKeyring: string; revision: number; wraps: unknown };
    expect(copy.revision).toBe(3);
    expect(
      findDeviceSlot(await decryptKeyring(amk, accountId, fromBase64Url(copy.encryptedKeyring)), "this-device"),
    ).toBe(0);
    expect(copy.wraps).toEqual({ passkey: "wrapped", other: "wrap-2" });
  });

  it("makes no copy on a device that had none", async () => {
    await updateKeyring(unlocked(), takeThisDevice);
    expect(device.has(`device-account:${accountId}`)).toBe(false);
  });

  it("a removed passkey no longer unlocks on this device, and the master key goes once every passkey has its wrap", async () => {
    device.set(`device-account:${accountId}`, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: server.revision,
      wraps: { kept: "wrapped", removed: null },
      credentialPublicKeys: { kept: null, removed: null },
    });
    await localMasterKeys.put(accountId, toBase64Url(amk));
    answering.credentialId = "removed";
    expect((await unlockOnDevice("rp"))?.accountId).toBe(accountId);
    useTransport({
      async request(path, init) {
        if (init.method === "DELETE" && path === "/api/account/credentials/removed") return {};
        if (init.method === "GET" && path === "/api/account")
          return {
            accountId,
            credentials: [{ id: "kept", createdDay: "2026-12-01", prfCapable: true, hasWrap: true }],
          };
        throw new Error(`unexpected ${init.method} ${path}`);
      },
    });
    await removePasskey(unlocked(), "rp", "removed");
    expect(await unlockOnDevice("rp")).toBeUndefined();
    expect(await localMasterKeys.get(accountId)).toBeUndefined();
  });

  it("signing out without an unlocked tab still drops the master key once every passkey has its wrap", async () => {
    device.set(`device-account:${accountId}`, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: server.revision,
      wraps: { kept: "wrapped", removed: null },
      credentialPublicKeys: { kept: null, removed: null },
    });
    await localMasterKeys.put(accountId, toBase64Url(amk));
    useTransport({
      async request(path, init) {
        if (init.method === "POST" && path === "/api/auth/logout") return {};
        if (init.method === "GET" && path === "/api/account")
          return {
            accountId,
            credentials: [{ id: "kept", createdDay: "2026-12-01", prfCapable: true, hasWrap: true }],
          };
        throw new Error(`unexpected ${init.method} ${path}`);
      },
    });
    await signOut();
    answering.credentialId = "removed";
    expect(await unlockOnDevice("rp")).toBeUndefined();
    expect(await localMasterKeys.get(accountId)).toBeUndefined();
  });

  it("removing the passkey made on this device leaves no copy here, so signing falls back to signing in", async () => {
    device.set(`device-account:${accountId}`, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: server.revision,
      wraps: { here: null },
      credentialPublicKeys: { here: null },
    });
    useTransport({
      async request(path, init) {
        if (init.method === "DELETE" && path === "/api/account/credentials/here") return {};
        throw new Error(`unexpected ${init.method} ${path}`);
      },
    });
    await removePasskey(unlocked(), "rp", "here");
    expect(await hasDeviceCopy()).toBe(false);
    expect(await unlockOnDevice("rp")).toBeUndefined();
  });

  it("a passkey the device's copy does not know is no unlock here, so signing falls back to signing in", async () => {
    device.set(`device-account:${accountId}`, {
      accountId,
      encryptedKeyring: server.encryptedKeyring,
      revision: server.revision,
      wraps: { here: "wrapped" },
      credentialPublicKeys: { here: null },
    });
    answering.credentialId = "phone";
    expect(await unlockOnDevice("rp")).toBeUndefined();
  });
});
