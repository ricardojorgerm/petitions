// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { generateTicketKeyPair, toBase64Url, randomBytes } from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { prepareTicket, finalizeBlindedToken } from "../src/protocol/ticket.ts";
import type { PendingSignature } from "../src/lib/signing/confirmation.ts";
const state = vi.hoisted(() => ({
  key: undefined as unknown,
  logged: true,
  saved: [] as unknown[],
  /** What the device holds for the attempt when the confirmation is kept, if another tab changed it. */
  stored: undefined as unknown,
}));
// An epoch whose keys the log does not announce comes without them.
vi.mock("../src/lib/membership/groups.ts", () => ({
  epochKeyById: async () => (state.logged ? state.key : { ...(state.key as object), keys: {} }),
}));
vi.mock("../src/lib/site/signing-worker-client.ts", () => ({
  finalizeBlindedTokenInWorker: (...args: Parameters<typeof finalizeBlindedToken>) => finalizeBlindedToken(...args),
}));
vi.mock("../src/lib/site/device-store.ts", async () => ({
  ...(await import("./device-memory.ts")).memoryDeviceStore(new Map()),
  getRecord: async () => structuredClone(state.stored),
  putRecord: async (_key: string, value: unknown) => {
    state.saved.push(structuredClone(value));
    state.stored = structuredClone(value);
  },
}));
import { confirmationFromFragment, pendingIsLive, verifyConfirmation } from "../src/lib/signing/confirmation.ts";

describe("confirmation recovery requires the original delivered cryptographic evidence", () => {
  let pending: PendingSignature, signature: string;
  let pair: Awaited<ReturnType<typeof generateTicketKeyPair>>;
  const now = new Date("2026-10-29T12:00:00Z");
  const options = { pendingSignatureHours: 72, submitDelaySeconds: { min: 5, max: 5 } };
  beforeAll(async () => {
    pair = await generateTicketKeyPair();
  });
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    state.logged = true;
    state.saved = [];
    state.stored = undefined;
    state.key = {
      epochId: "2026-10-29",
      issueFrom: new Date("2026-10-29"),
      issueUntil: new Date("2026-11-05"),
      redeemUntil: new Date("2026-11-08"),
      keys: { ticket: pair.publicKeySpki, admission: pair.publicKeySpki },
    };
    const ticket = await prepareTicket({ epochId: "2026-10-29", epochPublicKeySpki: pair.publicKeySpki });
    signature = toBase64Url(await blindSignTicket(pair.privateKeyPkcs8, ticket.blinded));
    pending = {
      kind: "member",
      pendingId: "abcdefghijklmnop",
      accountId: "account",
      petitionId: "petition",
      slug: "petition",
      title: "Petition",
      eligibleGroup: "members",
      versionHash: "",
      ciphertext: "",
      ciphertextHash: "",
      identitySecret: "",
      receiptCapsule: { accountId: "account", data: "", expiresAt: Date.now() + 86_400_000 },
      documentSnapshot: "{}",
      createdAt: now.getTime() - 1000,
      ticket: Object.fromEntries(
        Object.entries(ticket).map(([key, value]) => [key, value instanceof Uint8Array ? toBase64Url(value) : value]),
      ),
    } as PendingSignature;
    state.stored = pending;
  });
  afterEach(() => vi.useRealTimers());
  it("never re-creates a pending signature another tab deleted while this one was verifying", async () => {
    const opened = confirmationFromFragment(`#${pending.pendingId}.2026-10-29.${signature}`)!;
    state.stored = undefined;
    await expect(verifyConfirmation(pending, opened.credential, options)).rejects.toThrow();
    expect(state.saved).toEqual([]);
  });
  it("keeps the wait another tab stored, though this page read none", async () => {
    const opened = confirmationFromFragment(`#${pending.pendingId}.2026-10-29.${signature}`)!;
    const notBefore = now.getTime() + 60_000;
    state.stored = { ...pending, confirmation: { ...opened.credential, notBefore } };
    expect((await verifyConfirmation(pending, opened.credential, options)).notBefore).toBe(notBefore);
  });
  it("keeps what another tab stored for the attempt while this one was verifying", async () => {
    const opened = confirmationFromFragment(`#${pending.pendingId}.2026-10-29.${signature}`)!;
    // Meanwhile the account's signature on this petition was sent from another link.
    state.stored = { ...pending, superseded: "ab" };
    const checked = await verifyConfirmation(pending, opened.credential, options);
    expect(state.saved).toEqual([expect.objectContaining({ superseded: "ab", confirmation: expect.anything() })]);
    expect(checked.pending.superseded).toBe("ab");
  });
  it("verifies, saves bounded evidence before later work, and preserves the original delay on reload", async () => {
    const opened = confirmationFromFragment(`#${pending.pendingId}.2026-10-29.${signature}`)!;
    const first = await verifyConfirmation(pending, opened.credential, options);
    expect(state.saved).toHaveLength(1);
    expect(first.notBefore).toBe(now.getTime() + 5000);
    vi.setSystemTime(now.getTime() + 2000);
    const retried = await verifyConfirmation(first.pending, first.pending.confirmation!, options);
    expect(retried.notBefore).toBe(first.notBefore);
    expect(retried.pending.createdAt).toBe(pending.createdAt);
  });
  it("does not replace email possession with a timer, malformed fragment or other epoch", async () => {
    expect(confirmationFromFragment("#abcdefghijklmnop.2026-10-29")).toBeUndefined();
    expect(confirmationFromFragment(`#abcdefghijklmnop.2026-10-29.${signature}.extra.bad`)).toBeUndefined();
    await expect(verifyConfirmation(pending, { epochId: "2026-11-05", signature }, options)).rejects.toMatchObject({
      code: "ticket-invalid",
    });
    expect(state.saved).toHaveLength(0);
  });
  it("rejects a forged credential even when an old retry body exists", async () => {
    pending.body = { ciphertext: "same retained body" };
    await expect(
      verifyConfirmation(pending, { epochId: "2026-10-29", signature: toBase64Url(randomBytes(256)) }, options),
    ).rejects.toThrow();
    expect(state.saved).toHaveLength(0);
  });
  it("keeps the key check on every retry, and leaves the key's time window to the site's clock", async () => {
    state.logged = false;
    await expect(verifyConfirmation(pending, { epochId: "2026-10-29", signature }, options)).rejects.toMatchObject({
      code: "ticket-key-unlogged",
    });
    state.logged = true;
    // A device clock past the window, or before the signature was kept, stops nothing here.
    vi.setSystemTime(new Date("2026-11-08"));
    pending.createdAt = Date.now() + 3_600_000;
    expect(pendingIsLive(pending, 72)).toBe(true);
    expect((await verifyConfirmation(pending, { epochId: "2026-10-29", signature }, options)).epoch.epochId).toBe(
      "2026-10-29",
    );
  });
  it("never renews an expired pending attempt", async () => {
    pending.createdAt = now.getTime() - 72 * 3600000;
    expect(pendingIsLive(pending, 72)).toBe(false);
    await expect(verifyConfirmation(pending, { epochId: "2026-10-29", signature }, options)).rejects.toMatchObject({
      code: "confirmation-expired",
    });
    expect(state.saved).toHaveLength(0);
  });
  it("requires a valid admission credential when the pending attempt needs admission", async () => {
    const t = pending.ticket;
    pending.admission = {
      commitment: "123",
      salt: t.salt,
      token: t.token,
      inverse: t.inverse,
      randomizer: t.randomizer,
      blinded: t.blinded,
    };
    await expect(verifyConfirmation(pending, { epochId: "2026-10-29", signature }, options)).rejects.toThrow();
    await expect(
      verifyConfirmation(
        pending,
        { epochId: "2026-10-29", signature, admissionSignature: toBase64Url(randomBytes(256)) },
        options,
      ),
    ).rejects.toThrow();
    expect(state.saved).toHaveLength(0);
  });
});
