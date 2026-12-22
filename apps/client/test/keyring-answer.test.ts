// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { randomBytes } from "@petitions/crypto";

vi.mock("../src/lib/site/layered-keys-worker-client.ts", () => ({
  keyringWriteKeyInWorker: async () => new Uint8Array(32),
  signKeyringWriteInWorker: async () => new Uint8Array(64),
}));
const { fetchTransport, useTransport } = await import("../src/lib/site/api.ts");
const { putKeyring } = await import("../src/lib/account/keyring.ts");

afterEach(() => useTransport(fetchTransport));

it("takes a keyring write as done only from an answer that names the new revision", async () => {
  const write = () => putKeyring(randomBytes(32), "account", { revision: 1, encryptedKeyring: "sealed" });
  for (const answer of [{}, { revision: "2" }, { revision: 0 }, null]) {
    useTransport({ request: async () => answer });
    await expect(write()).rejects.toMatchObject({ code: "generic" });
  }
  useTransport({ request: async () => ({ revision: 2 }) });
  await expect(write()).resolves.toBe(2);
});
