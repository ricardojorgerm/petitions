// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";
import {
  encryptKeyring,
  generateRecoveryCode,
  newKeyring,
  parseRecoveryCode,
  randomBytes,
  toBase64Url,
  wrapForRecovery,
} from "@petitions/crypto";

const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
const tab = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (key: string) => tab.get(key) ?? null,
  setItem: (key: string, value: string) => void tab.set(key, value),
  removeItem: (key: string) => void tab.delete(key),
});
const browser = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => browser.get(key) ?? null,
  setItem: (key: string, value: string) => void browser.set(key, value),
  removeItem: (key: string) => void browser.delete(key),
});
// The person cancels the new passkey's prompt.
vi.mock("../src/lib/account/webauthn.ts", () => ({
  createPasskey: async () => {
    throw new Error("cancelled");
  },
}));
vi.mock("../src/lib/site/layered-keys-worker-client.ts", () => ({
  recoverySignInWorker: async () => ({ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }),
}));

const { useTransport } = await import("../src/lib/site/api.ts");
const { hasUnexpiredSessionMark } = await import("../src/lib/site/session-mark.ts");
const { recoverWithCode } = await import("../src/lib/account/recovery.ts");

it("a recovery whose new passkey is cancelled leaves no session behind", async () => {
  const accountId = "account";
  const amk = randomBytes(32);
  const recoveryCode = generateRecoveryCode();
  const recoveryWrap = await wrapForRecovery(parseRecoveryCode(recoveryCode)!, amk, accountId);
  const encryptedKeyring = await encryptKeyring(amk, accountId, newKeyring());
  let session = false;
  useTransport({
    async request(path, init) {
      if (path === "/api/auth/recovery/nonce") return { nonce: toBase64Url(randomBytes(32)) };
      if (path === "/api/auth/recovery") {
        session = true;
        return {
          accountId,
          encryptedKeyring: toBase64Url(encryptedKeyring),
          recoveryWrap: toBase64Url(recoveryWrap),
          sessionExpiresAt: new Date(Date.now() + 12 * 3_600_000).toISOString(),
        };
      }
      if (path === "/api/auth/register/options") return { nonce: "nonce", options: {} };
      if (path === "/api/auth/logout") {
        session = false;
        return {};
      }
      throw new Error(`unexpected ${init.method} ${path}`);
    },
  });

  await expect(recoverWithCode(recoveryCode, "rp")).rejects.toThrow("cancelled");
  expect(session).toBe(false);
  expect(hasUnexpiredSessionMark()).toBe(false);
});
