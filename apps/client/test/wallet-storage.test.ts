// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { aeadEncrypt, additionalData, canonicalBytes, LABELS, randomBytes, toBase64Url } from "@petitions/crypto";
const store = vi.hoisted(() => new Map<string, unknown>());
// The wallet's week is the current one: unassigned tickets expire with it, so a fixed date goes stale.
const EPOCH = vi.hoisted(() => new Date().toISOString().slice(0, 10));
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));
vi.mock("../src/lib/membership/groups.ts", () => ({
  currentEpochKey: async () => ({ epochId: EPOCH }),
}));
import { takeTicket, wallets, walletTickets } from "../src/lib/membership/allowance.ts";
import { sweepDeviceTables, useTables } from "../src/lib/site/device-tables.ts";
import { forgetOnDevice, type UnlockedAccount } from "../src/lib/account/index.ts";
useTables(wallets, walletTickets);
afterEach(() => {
  store.clear();
});
it("keeps tickets in independently removable ciphertexts, preserving unused allowance", async () => {
  const unlocked = { accountId: "account", amk: randomBytes(32) } as UnlockedAccount;
  const ticket = () => ({
    salt: toBase64Url(randomBytes(32)),
    token: toBase64Url(randomBytes(32)),
    inverse: toBase64Url(randomBytes(256)),
    randomizer: toBase64Url(randomBytes(32)),
    blinded: toBase64Url(randomBytes(256)),
    signature: toBase64Url(randomBytes(256)),
  });
  const ticketIds = [0, 1].map(() => crypto.randomUUID());
  for (const id of ticketIds)
    store.set(`wallet-item:${id}`, {
      expiresAt: Date.now() + 86_400_000,
      sealed: await aeadEncrypt(
        unlocked.amk,
        canonicalBytes(ticket()),
        additionalData(LABELS.wallet, "account", EPOCH, `wallet-item:${id}`),
      ),
    });
  const wallet = { version: 1, epochId: EPOCH, state: "collected", slot: 0, tickets: ticketIds };
  store.set(`wallet:account:${EPOCH}`, {
    sealed: await aeadEncrypt(unlocked.amk, canonicalBytes(wallet), additionalData(LABELS.wallet, "account", EPOCH)),
    expiresAt: Date.now() + 86_400_000,
  });
  const first = await takeTicket(unlocked, "first-public-code");
  expect(first).toBeDefined();
  expect(ticketIds).toContain(first!.storageKey);
  expect(JSON.stringify([...store])).not.toContain("first-public-code");
  // Confirmation on another landing page can delete just this opaque ciphertext without the AMK.
  store.delete(`wallet-item:${first!.storageKey}`);
  const second = await takeTicket(unlocked, "second-public-code");
  expect(second).toBeDefined();
  expect(second!.storageKey).not.toBe(first!.storageKey);
  expect(toBase64Url(second!.ticket.token)).not.toBe(toBase64Url(first!.ticket.token));
  // The week's wallet goes by itself with its last ticket: no record says which weeks this device was used.
  await sweepDeviceTables(Date.now() + 30 * 86_400_000);
  expect([...store.keys()]).toEqual([]);
});

it("forgets an account's wallets with the tickets they name, and leaves tickets they do not name", async () => {
  const unlocked = {
    accountId: "account",
    amk: randomBytes(32),
    keyring: { identitySecret: "secret" },
  } as UnlockedAccount;
  const named = crypto.randomUUID();
  const unnamed = crypto.randomUUID();
  for (const id of [named, unnamed])
    store.set(`wallet-item:${id}`, { expiresAt: Date.now() + 86_400_000, sealed: randomBytes(64) });
  const wallet = { version: 1, epochId: EPOCH, state: "collected", slot: 0, tickets: [named] };
  store.set(`wallet:account:${EPOCH}`, {
    sealed: await aeadEncrypt(unlocked.amk, canonicalBytes(wallet), additionalData(LABELS.wallet, "account", EPOCH)),
    expiresAt: Date.now() + 86_400_000,
  });
  // Forgetting the account on the device takes them: its wallets' table knows its tickets.
  await forgetOnDevice(unlocked.accountId, unlocked);
  expect([...store.keys()]).toEqual([`wallet-item:${unnamed}`]);
});
