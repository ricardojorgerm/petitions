// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateTicketKeyPair, randomBytes, toBase64Url } from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { finalizeBlindedToken, prepareTicket, storeTicket } from "../src/protocol/ticket.ts";
import type { GuestReceipt } from "../src/lib/signing/guest-receipts.ts";
import type { GuestWithdrawalPending } from "../src/lib/signing/guest-withdraw.ts";

const state = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  key: undefined as unknown,
  /** A key whose next deletion fails, as a storage error would. */
  failDelete: undefined as string | undefined,
  /** When the week of 16 November ends and that of 23 November begins, by the device's clock; 0: not asked. */
  changeover: 0,
}));
vi.mock("../src/lib/site/device-store.ts", async () => {
  const store = (await import("./device-memory.ts")).memoryDeviceStore(state.store);
  return {
    ...store,
    deleteRecords: async (keys: readonly string[]) => {
      if (state.failDelete !== undefined && keys.includes(state.failDelete)) {
        state.failDelete = undefined;
        throw new Error("storage error");
      }
      await store.deleteRecords(keys);
    },
  };
});
vi.mock("../src/lib/membership/groups.ts", () => ({
  epochKeyById: async () => state.key,
  // With a changeover set: the week the log announces for a time, the device's own when none is given.
  currentEpochKey: async (at = new Date()) => {
    if (!state.changeover) return state.key;
    const later = at.getTime() >= state.changeover;
    const issueFrom = state.changeover - (later ? 0 : 7 * 86_400_000);
    return {
      ...(state.key as object),
      epochId: later ? "2026-11-23" : "2026-11-16",
      issueFrom: new Date(issueFrom),
      issueUntil: new Date(issueFrom + 7 * 86_400_000),
    };
  },
}));
vi.mock("../src/lib/membership/admission.ts", () => ({
  prepareAdmission: async (_epoch: unknown, commitment: string) => ({ commitment, blinded: "blinded" }),
}));
vi.mock("../src/lib/site/signing-worker-client.ts", () => ({
  finalizeBlindedTokenInWorker: (...args: Parameters<typeof finalizeBlindedToken>) => finalizeBlindedToken(...args),
  prepareTicketInWorker: (...args: Parameters<typeof prepareTicket>) => prepareTicket(...args),
}));

const { ApiError, useTransport } = await import("../src/lib/site/api.ts");
const { saveGuestReceipt, openGuestReceipts } = await import("../src/lib/signing/guest-receipts.ts");
const { requestGuestWithdrawal, requestMemberWithdrawal, withdrawWithGuestLink } =
  await import("../src/lib/signing/guest-withdraw.ts");
const withdrawPendingKey = (pendingId: string) => `withdraw-pending:${pendingId}`;

const EPOCH = "2026-11-16";

describe("withdrawing a guest signature with its email link", () => {
  let pair: Awaited<ReturnType<typeof generateTicketKeyPair>>;
  let privateKey: Uint8Array;
  const mailboxKey = randomBytes(32);
  const noWait = async () => undefined;

  beforeAll(async () => {
    pair = await generateTicketKeyPair();
    privateKey = pair.privateKeyPkcs8;
  });
  beforeEach(() => {
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    state.store.clear();
    state.key = { epochId: EPOCH, keys: { "guest-withdrawal": pair.publicKeySpki } };
  });

  /** This mailbox's received signature on `petitionId`, with its pending record still here. */
  async function signed(petitionId = "p-1") {
    const secret = toBase64Url(randomBytes(16));
    const pendingId = toBase64Url(randomBytes(16));
    state.store.set(`pending:${pendingId}`, { kind: "guest" });
    const receipt: GuestReceipt = {
      petitionId,
      slug: `peticao-${petitionId}`,
      title: "Árvores",
      versionHash: "00",
      day: "2026-11-20",
      ciphertextHash: "11",
      secret,
      pendingId,
      status: "received",
    };
    await saveGuestReceipt(mailboxKey, receipt, Date.now() + 86_400_000);
    return { secret, pendingId };
  }

  /** A withdrawal email's link, kept on this browser; `code` when the signer typed one with the request. */
  async function linkKept(code?: Uint8Array) {
    const ticket = await prepareTicket({ epochId: EPOCH, epochPublicKeySpki: pair.publicKeySpki });
    const pendingId = toBase64Url(randomBytes(16));
    state.store.set(withdrawPendingKey(pendingId), {
      kind: "guest",
      petitionId: "p-1",
      slug: "peticao-p-1",
      ticket: storeTicket(ticket),
      ...(code ? { code: toBase64Url(code) } : {}),
      createdAt: Date.now(),
      completion: {
        signature: toBase64Url(await blindSignTicket(privateKey, ticket.blinded)),
        mailboxKey: toBase64Url(mailboxKey),
      },
    } satisfies GuestWithdrawalPending);
    return pendingId;
  }

  function site() {
    const notices: { secret: string }[] = [];
    useTransport({
      async request(path, init) {
        expect(path).toBe("/api/withdrawals/guest");
        notices.push(init.body as { secret: string });
        return { status: "received" };
      },
    });
    return notices;
  }

  it("a refused email request leaves no pending withdrawal behind; an unanswered one keeps it", async () => {
    const pendingWithdrawals = () => [...state.store.keys()].filter((key) => key.startsWith("withdraw-pending:"));
    const answering = (failure: InstanceType<typeof ApiError>) =>
      useTransport({
        async request(path) {
          expect(path).toBe("/api/withdrawals/guest-email");
          throw failure;
        },
      });
    const page = { petitionId: "p-1", slug: "peticao-p-1" };
    answering(new ApiError("busy", "", 503));
    await expect(requestGuestWithdrawal(page, "ana@example.org", false)).rejects.toThrow();
    expect(pendingWithdrawals()).toEqual([]);
    answering(new ApiError("network", "", 0));
    // No answer: the email may still arrive, and the page says so.
    await expect(requestGuestWithdrawal(page, "ana@example.org", false)).resolves.toBe("maybe");
    expect(pendingWithdrawals()).toHaveLength(1);
  });

  it.each([
    ["a guest's", () => requestGuestWithdrawal({ petitionId: "p-1", slug: "peticao-p-1" }, "ana@example.org", false)],
    [
      "a member's, with an identity that joins again,",
      () =>
        requestMemberWithdrawal(
          { petitionId: "p-1", slug: "peticao-p-1", eligibleGroup: "g" },
          "ana@example.org",
          false,
          "AAAA",
          "commitment",
        ),
    ],
  ])(
    "%s email request goes once more, for the week next to the device's, when the site is in another",
    async (_, ask) => {
      const pendingWithdrawals = () => [...state.store.keys()].filter((key) => key.startsWith("withdraw-pending:"));
      /** The site, in week `current`: the weeks it was asked for, each other one refused. */
      const siteIn = (current?: string) => {
        const weeks: string[] = [];
        useTransport({
          async request(_path, init) {
            weeks.push((init.body as { epochId: string }).epochId);
            if (weeks.at(-1) !== current) throw new ApiError("epoch-changed", "", 409);
            return {};
          },
        });
        return weeks;
      };
      // A clock that is slow, with a minute of its week left: the site is already in the next week.
      state.changeover = Date.now() + 60_000;
      let weeks = siteIn("2026-11-23");
      await ask();
      expect(weeks).toEqual(["2026-11-16", "2026-11-23"]);
      // A clock that is fast, a minute into a week the site has not begun: the week before.
      state.changeover = Date.now() - 60_000;
      weeks = siteIn("2026-11-16");
      await ask();
      expect(weeks).toEqual(["2026-11-23", "2026-11-16"]);
      // Only the two requests the site took are waiting for their link.
      expect(pendingWithdrawals()).toHaveLength(2);
      // Once only: a second refusal is said, and nothing more waits.
      weeks = siteIn();
      await expect(ask()).rejects.toMatchObject({ code: "epoch-changed" });
      expect([weeks.length, pendingWithdrawals().length]).toEqual([2, 2]);
      state.changeover = 0;
    },
  );

  it("a mistyped code sends its notice and leaves this browser's receipt, and its secret, in place", async () => {
    const own = await signed();
    const notices = site();
    const mistyped = randomBytes(16);
    expect(await withdrawWithGuestLink(await linkKept(), noWait, mistyped)).toBe("notice-sent");
    expect(notices).toEqual([expect.objectContaining({ secret: toBase64Url(mistyped) })]);
    expect((await openGuestReceipts(mailboxKey)).map((item) => item.receipt.secret)).toEqual([own.secret]);
    expect(state.store.has(`pending:${own.pendingId}`)).toBe(true);

    // The receipt's own secret then withdraws it: that receipt and its pending record go.
    expect(await withdrawWithGuestLink(await linkKept(), noWait)).toBe("notice-sent");
    expect(notices[1]).toMatchObject({ secret: own.secret });
    expect(await openGuestReceipts(mailboxKey)).toEqual([]);
    expect(state.store.has(`pending:${own.pendingId}`)).toBe(false);
  });

  it("two tabs with one link send one notice, and the tab that did not send it says so", async () => {
    const own = await signed();
    const notices = site();
    const link = await linkKept();
    // One tab with a mistyped code, the other with this browser's receipt.
    const outcomes = await Promise.all([
      withdrawWithGuestLink(link, noWait, randomBytes(16)),
      withdrawWithGuestLink(link, noWait),
    ]);
    expect(notices).toHaveLength(1);
    expect([...outcomes].sort()).toEqual(["gone", "notice-sent"]);
    // The receipt goes only if the notice that was sent carried its secret.
    const left = (await openGuestReceipts(mailboxKey)).map((item) => item.receipt.secret);
    expect(left).toEqual(notices[0]!.secret === own.secret ? [] : [own.secret]);
  });

  it("a cleanup cut short after the notice is finished by the next try: the waiting signature is not left behind", async () => {
    const own = await signed();
    const notices = site();
    const link = await linkKept();
    state.failDelete = `pending:${own.pendingId}`;
    await expect(withdrawWithGuestLink(link, noWait)).rejects.toThrow("storage error");
    expect(await withdrawWithGuestLink(link, noWait)).toBe("notice-sent");
    expect(notices.map((notice) => notice.secret)).toEqual([own.secret, own.secret]);
    expect(state.store.has(`pending:${own.pendingId}`)).toBe(false);
    expect(await openGuestReceipts(mailboxKey)).toEqual([]);
  });

  it("a code typed with the request forgets only the receipt it matches; other petitions are untouched", async () => {
    const own = await signed();
    const elsewhere = await signed("p-2");
    site();
    const typed = Uint8Array.from(Buffer.from(own.secret, "base64url"));
    expect(await withdrawWithGuestLink(await linkKept(typed), noWait)).toBe("notice-sent");
    expect((await openGuestReceipts(mailboxKey)).map((item) => item.receipt.secret)).toEqual([elsewhere.secret]);
  });
});
