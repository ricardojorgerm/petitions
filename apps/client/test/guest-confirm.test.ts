// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalize,
  generateTicketKeyPair,
  randomBytes,
  fromBase64Url,
  signingMessage,
  signingScope,
  toBase64Url,
  toHex,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { finalizeBlindedToken, prepareTicket, storeTicket } from "../src/protocol/ticket.ts";
import type { Translator } from "@petitions/core/i18n";
import type { GuestPendingSignature } from "../src/lib/signing/confirmation.ts";
import type { SendingGuestReceipt } from "../src/lib/signing/guest-receipts.ts";

const state = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  key: undefined as unknown,
  logged: new Set<string>(),
  proofs: [] as { commitments: string[]; identitySecret: Uint8Array; message: Uint8Array; scope: Uint8Array }[],
  /** Runs during the random wait, as another tab would. */
  duringWait: undefined as (() => void) | undefined,
}));
vi.mock("../src/lib/site/device-store.ts", async () =>
  (await import("./device-memory.ts")).memoryDeviceStore(state.store),
);
vi.mock("../src/lib/membership/groups.ts", () => ({ epochKeyById: async () => state.key }));
vi.mock("../src/lib/site/signing-worker-client.ts", () => ({
  finalizeBlindedTokenInWorker: (...args: Parameters<typeof finalizeBlindedToken>) => finalizeBlindedToken(...args),
}));
vi.mock("../src/lib/site/logs.ts", () => ({
  hasSubmissionInLog: async (_petition: string, code: string) => state.logged.has(code),
}));
vi.mock("../src/lib/site/dom.ts", () => ({ sleep: async () => state.duringWait?.() }));
// The prover worker, as the guest uses it: the commitment of the identity it is given, and a proof per request.
vi.mock("../src/lib/membership/prover.ts", () => ({
  commitmentFor: async (secret: Uint8Array) => toBase64Url(secret),
  prove: async (request: (typeof state.proofs)[number]) => {
    state.proofs.push({ ...request, identitySecret: request.identitySecret.slice() });
    return { merkleTreeDepth: 24, merkleTreeRoot: "1", nullifier: "2", message: "3", scope: "4", points: [] };
  },
}));

const { ApiError, useTransport } = await import("../src/lib/site/api.ts");
const { confirmGuest } = await import("../src/lib/signing/guest-confirm.ts");
const { guestReceipts, openGuestReceipts } = await import("../src/lib/signing/guest-receipts.ts");
const { sweepDeviceTables, useTables } = await import("../src/lib/site/device-tables.ts");

const EPOCH = "2026-11-16";
const options = {
  pendingSignatureHours: 72,
  submitDelaySeconds: { min: 0, max: 0 },
  treeDepth: 24,
  artifacts: { wasm: "w", zkey: "z" },
};
const t = { t: (key: string) => key } as unknown as Translator;

/** The site, as the browser sees it: each answer in turn, then "received". Records every body sent. */
function site(...answers: (Error | "accepted-then-lost")[]) {
  const sent: string[] = [];
  useTransport({
    async request(path, init) {
      expect(path).toBe("/api/submissions/guest");
      sent.push(canonicalize(init.body));
      const answer = answers.shift();
      if (answer === "accepted-then-lost") throw new ApiError("network", "", 0);
      if (answer) throw answer;
      return { status: "received" };
    },
  });
  return sent;
}

describe("confirming a guest signature from its link", () => {
  let pair: Awaited<ReturnType<typeof generateTicketKeyPair>>;
  let privateKey: Uint8Array;

  beforeAll(async () => {
    pair = await generateTicketKeyPair();
    privateKey = pair.privateKeyPkcs8;
  });
  beforeEach(() => {
    state.store.clear();
    state.logged.clear();
    state.proofs.length = 0;
    state.duringWait = undefined;
    state.key = {
      epochId: EPOCH,
      issueFrom: new Date(Date.now() - 86_400_000),
      issueUntil: new Date(Date.now() + 6 * 86_400_000),
      redeemUntil: new Date(Date.now() + 9 * 86_400_000),
      // Only the guest key is announced: a guest ticket is checked against that key, never the ticket key.
      keys: { guest: pair.publicKeySpki },
    };
  });

  /** A pending guest signature on this browser and the link its email brings, for `mailboxKey`. */
  async function waiting(mailboxKey = randomBytes(32), petitionId = "p-1") {
    const ticket = await prepareTicket({ epochId: EPOCH, epochPublicKeySpki: pair.publicKeySpki });
    const pendingId = toBase64Url(randomBytes(16));
    const pending: GuestPendingSignature = {
      kind: "guest",
      pendingId,
      petitionId,
      slug: `peticao-${petitionId}`,
      title: "Árvores",
      versionHash: toBase64Url(randomBytes(32)),
      ciphertext: toBase64Url(randomBytes(256)),
      ciphertextHash: toBase64Url(randomBytes(32)),
      ticket: storeTicket(ticket),
      secret: toBase64Url(randomBytes(16)),
      withdrawalsUntil: "2027-06-01",
      documentSnapshot: "{}",
      createdAt: Date.now() - 1000,
    };
    state.store.set(`pending:${pendingId}`, pending);
    const signature = toBase64Url(await blindSignTicket(privateKey, ticket.blinded));
    return {
      pending,
      mailboxKey,
      token: ticket.token,
      link: { pendingId, credential: { epochId: EPOCH, signature, mailboxKey: toBase64Url(mailboxKey) } },
    };
  }
  const receipts = (mailboxKey: Uint8Array) => openGuestReceipts(mailboxKey);

  it("writes the receipt, with the body and the secret, before the body leaves; a second tap sends nothing", async () => {
    const { pending, link, mailboxKey } = await waiting();
    const sent: string[] = [];
    useTransport({
      async request(_path, init) {
        sent.push(canonicalize(init.body));
        const [held] = await receipts(mailboxKey);
        expect(held!.receipt).toMatchObject({ status: "sending", secret: pending.secret });
        expect(canonicalize((held!.receipt as SendingGuestReceipt).body)).toBe(sent[0]);
        return { status: "received" };
      },
    });
    const first = await confirmGuest(link, options, t);
    expect(first).toMatchObject({ outcome: "received", receipt: { status: "received", secret: pending.secret } });
    expect(state.store.has(`pending:${link.pendingId}`)).toBe(false);
    const [kept] = await receipts(mailboxKey);
    expect(kept!.receipt).not.toHaveProperty("body");
    expect(kept!.expiresAt).toBeGreaterThan(Date.now() + 179 * 86_400_000);
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "received" });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing from another browser, where the link has no pending signature", async () => {
    const { link } = await waiting();
    state.store.clear();
    const sent = site();
    expect(await confirmGuest(link, options, t)).toEqual({ outcome: "other-browser" });
    expect(sent).toEqual([]);
  });

  it("keeps an unknown outcome through a 404 and a 429 on retry, then settles it with the same body", async () => {
    const { link, mailboxKey } = await waiting();
    const sent = site("accepted-then-lost", new ApiError("not-found", "", 404), new ApiError("rate-limited", "", 429));
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    // The pending signature is gone (it expires); the receipt alone carries the attempt on.
    state.store.delete(`pending:${link.pendingId}`);
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    expect((await receipts(mailboxKey))[0]!.receipt.status).toBe("sending");
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "received" });
    expect(new Set(sent).size).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it("keeps the retry body 72 hours; then the receipt and its secret stay, and only the log settles it", async () => {
    const { link, mailboxKey, pending } = await waiting();
    const sent = site("accepted-then-lost");
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    useTables(guestReceipts);
    await sweepDeviceTables(Date.now() + 73 * 3_600_000);
    const [kept] = await receipts(mailboxKey);
    expect(kept!.receipt).toMatchObject({ status: "sending", secret: pending.secret });
    expect(kept!.receipt).not.toHaveProperty("body");
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    state.logged.add(toHex(fromBase64Url(pending.ciphertextHash)));
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "received" });
    expect(sent).toHaveLength(1);
  });

  it("an answer found on a later tap removes the pending signature, so it is not offered again", async () => {
    const { link } = await waiting();
    site("accepted-then-lost");
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "unknown" });
    expect(state.store.has(`pending:${link.pendingId}`)).toBe(true);
    expect(await confirmGuest(link, options, t)).toMatchObject({ outcome: "received" });
    expect(state.store.has(`pending:${link.pendingId}`)).toBe(false);
  });

  it.each([
    ["removed", (key: string) => void state.store.delete(key)],
    [
      "expired",
      (key: string) =>
        void state.store.set(key, { ...(state.store.get(key) as object), createdAt: Date.now() - 73 * 3_600_000 }),
    ],
  ])("sends nothing when the pending signature was %s during the wait", async (_case, change) => {
    const { link, mailboxKey } = await waiting();
    const sent = site();
    state.duringWait = () => change(`pending:${link.pendingId}`);
    expect(await confirmGuest(link, options, t)).toEqual({ outcome: "expired", slug: "peticao-p-1" });
    expect(sent).toEqual([]);
    expect(await receipts(mailboxKey)).toEqual([]);
    expect(state.store.has(`pending:${link.pendingId}`)).toBe(false);
  });

  it("a refusal of the first request is conclusive: the receipt goes and the reason is shown", async () => {
    const { link, mailboxKey } = await waiting();
    site(new ApiError("rate-limited", "", 429));
    await expect(confirmGuest(link, options, t)).rejects.toMatchObject({ code: "rate-limited" });
    expect(await receipts(mailboxKey)).toEqual([]);
    // A rate limit may pass later: the pending signature stays for the retry button.
    expect(state.store.has(`pending:${link.pendingId}`)).toBe(true);
  });

  it.each(["petition-closed", "ticket-invalid", "guest-not-allowed"])(
    "a refusal for good (%s) drops the pending signature too, with nothing left to retry",
    async (code) => {
      const { link, mailboxKey } = await waiting();
      const refusal = new ApiError(code, "", 400);
      site(refusal);
      expect(await confirmGuest(link, options, t)).toEqual({ outcome: "refused", slug: "peticao-p-1", error: refusal });
      expect(await receipts(mailboxKey)).toEqual([]);
      expect(state.store.has(`pending:${link.pendingId}`)).toBe(false);
    },
  );

  it("the same mailbox signing again here sends nothing; another mailbox on this browser signs", async () => {
    const mailboxKey = randomBytes(32);
    site();
    expect(await confirmGuest((await waiting(mailboxKey)).link, options, t)).toMatchObject({ outcome: "received" });
    const sent = site();
    const again = await waiting(mailboxKey);
    expect(await confirmGuest(again.link, options, t)).toEqual({ outcome: "already-signed", slug: "peticao-p-1" });
    expect(sent).toEqual([]);
    expect(await confirmGuest((await waiting()).link, options, t)).toMatchObject({ outcome: "received" });
    expect(sent).toHaveLength(1);
  });

  it("proves with a throwaway identity, alone in its group, bound to this record, ticket and petition", async () => {
    const { pending, link, token } = await waiting();
    const sent = site();
    await confirmGuest(link, options, t);
    const [proof] = state.proofs;
    expect(proof!.commitments).toEqual([toBase64Url(proof!.identitySecret)]);
    expect(proof!.message).toEqual(
      await signingMessage(fromBase64Url(pending.versionHash), fromBase64Url(pending.ciphertextHash), token),
    );
    expect(proof!.scope).toEqual(await signingScope(pending.petitionId));
    expect(JSON.parse(sent[0]!)).toHaveProperty("proof.merkleTreeDepth", 24);
    // A second signature gets an identity of its own; a second tap of a used link proves nothing.
    await confirmGuest((await waiting()).link, options, t);
    await confirmGuest(link, options, t);
    expect(state.proofs).toHaveLength(2);
    expect(state.proofs[1]!.commitments).not.toEqual(proof!.commitments);
  });

  it("an earlier unknown attempt on this petition holds a new one back; other petitions are not touched", async () => {
    const mailboxKey = randomBytes(32);
    site("accepted-then-lost", "accepted-then-lost");
    await confirmGuest((await waiting(mailboxKey, "p-2")).link, options, t);
    await confirmGuest((await waiting(mailboxKey, "p-1")).link, options, t);
    // Petition 1's earlier attempt is retried (still lost); petition 2's is never sent again.
    const sent = site("accepted-then-lost");
    const next = await waiting(mailboxKey, "p-1");
    expect(await confirmGuest(next.link, options, t)).toEqual({ outcome: "earlier-unknown", slug: "peticao-p-1" });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({ petitionId: "p-1" });
  });

  it("refuses a link whose ticket was not signed with the guest key", async () => {
    const { link } = await waiting();
    const forged = { ...link, credential: { ...link.credential, signature: toBase64Url(randomBytes(256)) } };
    const sent = site();
    await expect(confirmGuest(forged, options, t)).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("guest links and receipt lifetimes", async () => {
  const { guestLinkFromFragment, confirmationFromFragment } = await import("../src/lib/signing/confirmation.ts");
  const { guestReceiptExpiry } = await import("../src/lib/signing/guest-receipts.ts");
  const signature = "s".repeat(512);
  const mailboxKey = "k".repeat(43);

  it("reads both guest link shapes and never takes one for a member's link", () => {
    const pendingId = "abcdefghijklmnop";
    expect(guestLinkFromFragment(`#g.${pendingId}.${EPOCH}.${signature}.${mailboxKey}`)).toEqual({
      pendingId,
      credential: { epochId: EPOCH, signature, mailboxKey },
    });
    expect(
      guestLinkFromFragment(`#g.${pendingId}.${EPOCH}.${signature}.${mailboxKey}.capsule-0123456789`),
    ).toMatchObject({
      credential: { capsule: "capsule-0123456789" },
    });
    expect(guestLinkFromFragment(`#${pendingId}.${EPOCH}.${signature}`)).toBeUndefined();
    expect(guestLinkFromFragment(`#g.${pendingId}.${EPOCH}.${signature}`)).toBeUndefined();
    expect(guestLinkFromFragment(`#g.${pendingId}.${EPOCH}.${signature}+.${mailboxKey}`)).toBeUndefined();
    expect(confirmationFromFragment(`#g.${pendingId}.${EPOCH}.${signature}.${mailboxKey}`)).toBeUndefined();
  });

  it("keeps a receipt for the first fixed span that covers withdrawals, at most 730 days", () => {
    const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
    const span = (until: string) => (guestReceiptExpiry("2026-11-20", until) - day("2026-11-20")) / 86_400_000;
    expect(span("2027-01-01")).toBe(90);
    // The last day withdrawals are accepted is covered whole: day 89 fits the first span, day 90 needs the next.
    expect(span("2027-02-17")).toBe(90);
    expect(span("2027-02-18")).toBe(180);
    expect(span("2027-02-19")).toBe(180);
    expect(span("2027-11-19")).toBe(365);
    expect(span("2028-06-01")).toBe(730);
    expect(span("2031-01-01")).toBe(730);
  });
});
