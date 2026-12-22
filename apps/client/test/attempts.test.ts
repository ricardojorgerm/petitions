// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, toBase64Url, toHex } from "@petitions/crypto";

// The device store is IndexedDB in the browser; here it is a map, sealed values kept as they are.
const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));

/** A whole signature waiting for its email link, as the email step stores it, with `fields` set. */
const waitingLink = (
  fields: Pick<PendingSignature, "accountId" | "petitionId" | "ciphertextHash"> & Partial<PendingSignature>,
) =>
  ({
    kind: "member",
    pendingId: "pending-0000000001",
    slug: "petition",
    title: "Petition",
    eligibleGroup: "members",
    versionHash: "",
    ciphertext: "",
    ticket: { epochId: "2026-11-23", salt: "", token: "", inverse: "", randomizer: "", blinded: "" },
    identitySecret: "",
    documentSnapshot: "{}",
    createdAt: Date.now(),
    receiptCapsule: { accountId: fields.accountId, data: "", expiresAt: Date.now() },
    ...fields,
  }) satisfies PendingSignature;

import { ApiError, fetchTransport, get, useTransport } from "../src/lib/site/api.ts";
import type { UnlockedAccount } from "../src/lib/account/index.ts";
import { EMAIL, finishAttempt, refusal, submissionVerdict } from "../src/lib/signing/attempts.ts";
import { sendSubmission, SubmissionFailure } from "../src/lib/signing/complete.ts";
import { readVault } from "../src/lib/account/vault.ts";
import type { PendingSignature } from "../src/lib/signing/confirmation.ts";
import type { SubmissionBody } from "../src/protocol/submission-body.ts";
import {
  checkIn,
  claimSignature,
  knownReceipts,
  keepRetry,
  ownSignature,
  readRetry,
  settleAttempt,
  startAttempt,
  syncReceipts,
  type Receipt,
} from "../src/lib/signing/state.ts";

describe("signing attempts live on the device first, and reach the vault at the check-in", () => {
  let blobs: Map<string, { data: string; revision: number }>;
  let paths: string[];
  let unlocked: UnlockedAccount;
  let receipt: Receipt;
  let failure: ApiError | undefined;
  let accepted: boolean;
  const body: SubmissionBody = {
    petitionId: "petition",
    versionHash: "version",
    ciphertext: "sealed",
    ticket: { epochId: "2026-10-22", salt: "salt", randomizer: "randomizer", signature: "ticket" },
    proof: {
      merkleTreeDepth: 20,
      merkleTreeRoot: "1",
      nullifier: "2",
      message: "3",
      scope: "4",
      points: ["0", "0", "0", "0", "0", "0", "0", "0"],
    },
  };

  beforeEach(() => {
    device.clear();
    blobs = new Map();
    paths = [];
    accepted = false;
    failure = undefined;
    unlocked = { accountId: "account", amk: randomBytes(32) } as UnlockedAccount;
    receipt = {
      accountId: unlocked.accountId,
      petitionId: "petition",
      slug: "petition",
      title: "Petition",
      versionHash: "00",
      ciphertextHash: toHex(randomBytes(32)),
      day: new Date().toISOString().slice(0, 10),
      route: "allowance",
      status: "unknown",
    };
    useTransport({
      async request(path, init) {
        paths.push(path);
        if (path.includes("submissions-log"))
          return {
            entries: accepted
              ? [{ seq: 1, ciphertextHash: receipt.ciphertextHash, entryHash: "hash", day: receipt.day }]
              : [],
            next: null,
          };
        if (init.method === "POST") {
          expect(init.anonymous).toBe(true);
          expect(init.body).toEqual(body);
          if (failure) throw failure;
          accepted = true;
          return {};
        }
        if (init.method === "GET") return blobs.get(path) ?? { data: null, revision: null };
        if (init.method === "PUT") {
          const value = init.body as { data: string; revision: number | null };
          const current = blobs.get(path);
          if ((current?.revision ?? null) !== value.revision) throw new ApiError("blob-conflict", "", 409);
          blobs.set(path, { data: value.data, revision: (value.revision ?? 0) + 1 });
          return {};
        }
        if (init.method === "DELETE") {
          blobs.delete(path);
          return {};
        }
        throw new Error(`Unexpected request: ${path}`);
      },
    });
  });
  afterEach(() => useTransport(fetchTransport));

  async function prepare() {
    await startAttempt(unlocked, receipt);
    await keepRetry(unlocked, receipt.ciphertextHash, body);
    receipt = (await ownSignature(unlocked, receipt.petitionId))!;
  }
  const accountRequests = () => paths.filter((path) => path.startsWith("/api/account"));

  it("keeps the attempt and its exact body on the device: nothing identified is sent while signing", async () => {
    await prepare();
    expect(receipt.hasRetry).toBe(true);
    expect(await readRetry(unlocked, receipt)).toEqual(body);
    expect(accountRequests()).toEqual([]);
    expect(device.get("last-signature")).toBeTypeOf("number");
    await settleAttempt(unlocked, receipt.ciphertextHash, "received");
    expect(await readRetry(unlocked, receipt)).toBeUndefined();
    expect((await ownSignature(unlocked, receipt.petitionId))!.status).toBe("received");
    expect(accountRequests()).toEqual([]);
  });

  it.each([0, 400, 409, 429, 500])(
    "keeps the attempt and exact body when a retry returns %i without acceptance evidence",
    async (status) => {
      await prepare();
      failure = new ApiError("rejected", "", status);
      expect(await finishAttempt(unlocked, receipt)).toBe("unknown");
      expect(await readRetry(unlocked, receipt)).toEqual(body);
      expect(await knownReceipts(unlocked)).toHaveLength(1);
    },
  );

  it.each(["ticket-spent", "petition-closed", "epoch-not-redeemable", "root-expired"])(
    "settles a retry refused with %s after the exact-retry lookup: the body was never accepted",
    async (code) => {
      await prepare();
      failure = new ApiError(code, "", code === "ticket-spent" ? 409 : 400);
      expect(await finishAttempt(unlocked, receipt)).toBe("removed");
      expect(await readRetry(unlocked, receipt)).toBeUndefined();
      expect(await knownReceipts(unlocked)).toHaveLength(0);
    },
  );

  it.each([
    ["network", 0],
    ["rate-limited", 429],
    ["not-found", 404],
    ["busy", 503],
    ["generic", 502],
  ])("keeps a retry answered %s open: it says nothing about the first request", async (code, status) => {
    await prepare();
    failure = new ApiError(code, "", status);
    // A "busy" is retried through the recovery window: its waits pass at once here.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let settled: string | undefined;
    void finishAttempt(unlocked, receipt).then((outcome) => (settled = outcome));
    while (settled === undefined) await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    expect(settled).toBe("unknown");
    expect(await readRetry(unlocked, receipt)).toEqual(body);
  });

  it("settles a first send refused for its proof of work, so another attempt on the petition can start", async () => {
    await startAttempt(unlocked, receipt);
    failure = new ApiError("work-needed", "", 429);
    expect(submissionVerdict(await sendSubmission(body).catch((error: unknown) => error), false)).toBe("transient");
    await settleAttempt(unlocked, receipt.ciphertextHash, "removed");
    const next = { ...receipt, ciphertextHash: toHex(randomBytes(32)) };
    await startAttempt(unlocked, next);
    expect(await knownReceipts(unlocked)).toEqual([next]);
  });

  it("gives an email link back its turn when the attempt that replaced it is refused outright", async () => {
    const waitingHash = randomBytes(32);
    const waiting = waitingLink({
      accountId: unlocked.accountId,
      petitionId: receipt.petitionId,
      ciphertextHash: toBase64Url(waitingHash),
    });
    device.set("pending:email", waiting);
    await prepare();
    expect(device.get("pending:email")).toEqual({ ...waiting, superseded: receipt.ciphertextHash });
    failure = new ApiError("ticket-invalid", "", 400);
    expect(await finishAttempt(unlocked, receipt)).toBe("removed");
    expect(device.get("pending:email")).toEqual(waiting);
    // The link's own claim now goes through.
    await claimSignature(unlocked.accountId, receipt.petitionId, toHex(waitingHash), async () => undefined);
  });

  it("keeps the link replaced while the replacing attempt may still count", async () => {
    device.set(
      "pending:email",
      waitingLink({
        accountId: unlocked.accountId,
        petitionId: receipt.petitionId,
        ciphertextHash: toBase64Url(randomBytes(32)),
      }),
    );
    await prepare();
    failure = new ApiError("network", "", 0);
    expect(await finishAttempt(unlocked, receipt)).toBe("unknown");
    expect(device.get("pending:email")).toMatchObject({ superseded: receipt.ciphertextHash });
  });

  it("can confirm the original request after a rate-limited retry and an initially empty log", async () => {
    await prepare();
    failure = new ApiError("rate-limited", "", 429);
    expect(await finishAttempt(unlocked, receipt)).toBe("unknown");
    accepted = true; // The earlier request commits after the first log read.
    expect(await finishAttempt(unlocked, receipt)).toBe("received");
    expect(await readRetry(unlocked, receipt)).toBeUndefined();
  });

  it("keeps missing-body attempts pending until the log confirms acceptance", async () => {
    await startAttempt(unlocked, receipt);
    expect(await finishAttempt(unlocked, receipt)).toBe("unknown");
    accepted = true;
    expect(await finishAttempt(unlocked, receipt)).toBe("received");
  });

  it("lets two attempts on a petition be open, but only the first to be sent goes, even when two tabs race", async () => {
    const other = { ...receipt, ciphertextHash: toHex(randomBytes(32)) };
    await Promise.all([startAttempt(unlocked, receipt), startAttempt(unlocked, other)]);
    const results = await Promise.all([
      keepRetry(unlocked, receipt.ciphertextHash, body),
      keepRetry(unlocked, other.ciphertextHash, body),
    ]);
    expect(results.sort()).toEqual(["superseded", undefined]);
    // And once one was sent, no new attempt on the petition can start.
    expect(await startAttempt(unlocked, { ...receipt, ciphertextHash: toHex(randomBytes(32)) })).toBe("superseded");
  });

  it("marks a signature waiting for its email link as replaced once another is sent, and refuses to send it", async () => {
    const waitingHash = randomBytes(32);
    device.set(
      "pending:waiting",
      waitingLink({
        accountId: unlocked.accountId,
        petitionId: receipt.petitionId,
        ciphertextHash: toBase64Url(waitingHash),
      }),
    );
    await startAttempt(unlocked, receipt);
    await keepRetry(unlocked, receipt.ciphertextHash, body);
    expect(device.get("pending:waiting")).toMatchObject({ superseded: receipt.ciphertextHash });
    expect(
      await claimSignature(unlocked.accountId, receipt.petitionId, toHex(waitingHash), async () => undefined),
    ).toBe("superseded");
  });

  it("refuses a new attempt's send once a waiting email signature was sent from its link", async () => {
    device.set(
      "pending:sent",
      waitingLink({
        accountId: unlocked.accountId,
        petitionId: receipt.petitionId,
        ciphertextHash: toBase64Url(randomBytes(32)),
        body,
      }),
    );
    await startAttempt(unlocked, receipt);
    expect(await keepRetry(unlocked, receipt.ciphertextHash, body)).toBe("superseded");
  });

  it("allows a fresh reservation after an old unconfirmed email is explicitly discarded", async () => {
    const expired = { ...receipt, route: "email" as const, status: "awaiting-email" as const, day: "2026-10-01" };
    await startAttempt(unlocked, expired);
    await settleAttempt(unlocked, expired.ciphertextHash, "removed");
    const next = { ...receipt, ciphertextHash: toHex(randomBytes(32)) };
    await startAttempt(unlocked, next);
    const stored = next;
    expect(await knownReceipts(unlocked)).toEqual([stored]);
  });

  it("carries attempts to the vault at the check-in, removals included, and never a public hash in a URL", async () => {
    await prepare();
    const second = { ...receipt, petitionId: "other", ciphertextHash: toHex(randomBytes(32)) };
    await startAttempt(unlocked, second);
    await settleAttempt(unlocked, second.ciphertextHash, "removed");
    const merged = await syncReceipts(unlocked);
    expect(merged.map((row) => row.ciphertextHash)).toEqual([receipt.ciphertextHash]);
    expect((await readVault(unlocked, "receipts"))!.map((row) => row.ciphertextHash)).toEqual([receipt.ciphertextHash]);
    expect(merged[0]).not.toHaveProperty("documentSnapshot");
    // The device keeps the body (only it can re-send the exact request) and a copy of what the vault holds.
    expect(await readRetry(unlocked, receipt)).toEqual(body);
    expect(device.has("attempts:account")).toBe(false);
    expect(await ownSignature(unlocked, receipt.petitionId)).toMatchObject({ ciphertextHash: receipt.ciphertextHash });
    expect(paths.every((path) => !path.includes(receipt.ciphertextHash.slice(0, 40)))).toBe(true);
    // A received signature is never removed by a stale removal from another device.
    await settleAttempt(unlocked, receipt.ciphertextHash, "received");
    await syncReceipts(unlocked);
    await settleAttempt(unlocked, receipt.ciphertextHash, "removed");
    expect((await syncReceipts(unlocked)).map((row) => row.status)).toEqual(["received"]);
  });

  it("keeps exact retry bodies on the originating device across a check-in", async () => {
    await prepare();
    await keepRetry(unlocked, receipt.ciphertextHash, body);
    await syncReceipts(unlocked);
    expect(await readRetry(unlocked, receipt)).toEqual(body);
    expect([...blobs.keys()].some((key) => key.includes("retry-"))).toBe(false);
  });

  it("keeps the retry pending when a check-in copied the attempt to the vault before its body was kept", async () => {
    await startAttempt(unlocked, receipt);
    await syncReceipts(unlocked);
    await keepRetry(unlocked, receipt.ciphertextHash, body);
    expect((await ownSignature(unlocked, receipt.petitionId))!.hasRetry).toBe(true);
    expect((await syncReceipts(unlocked)).find((row) => row.ciphertextHash === receipt.ciphertextHash)).toMatchObject({
      hasRetry: true,
    });
  });

  it("checks in only once the device has been quiet for the window since its last signature", async () => {
    await prepare();
    expect((await checkIn(unlocked, 6)).length).toBe(1);
    expect(accountRequests()).toEqual([]);
    device.set("last-signature", Date.now() - 7 * 3_600_000);
    await checkIn(unlocked, 6);
    expect(accountRequests().length).toBeGreaterThan(0);
    expect(device.get("last-backup:account")).toBeTypeOf("number");
  });

  it("records every request that carries the session cookie as an identified moment", async () => {
    await get("/api/account/blobs/vault/x");
    await vi.waitFor(() => expect(device.get("last-identified")).toBeTypeOf("number"));
    device.delete("last-identified");
    await get("/api/groups/members", true);
    expect(device.has("last-identified")).toBe(false);
  });
});

describe("one table of refusals that settle a request", () => {
  const sent = (code: string, status: number) => new SubmissionFailure(new ApiError(code, "", status));

  it.each([
    ["busy", 503],
    ["rate-limited", 429],
    ["not-found", 404],
    ["guest-disabled", 403],
    ["epoch-changed", 400],
    ["email-invalid", 400],
    ["work-needed", 429],
  ])("an email request refused with %s queued nothing", (code, status) => {
    expect(refusal(EMAIL, new ApiError(code, "", status))).toBeTruthy();
  });

  it.each([
    ["network", 0],
    ["generic", 502],
    ["busy", 0],
  ])("an email request answered %s (status %i) may still send its email", (code, status) => {
    expect(refusal(EMAIL, new ApiError(code, "", status))).toBeUndefined();
  });

  it("a rate limit settles a first submission but not a retry, whose earlier request may have committed", () => {
    expect(submissionVerdict(sent("rate-limited", 429), false)).toBe("transient");
    expect(submissionVerdict(sent("rate-limited", 429), true)).toBe("unknown");
    // So does a refused proof of work, answered before the request reaches its route.
    expect(submissionVerdict(sent("work-needed", 429), false)).toBe("transient");
    expect(submissionVerdict(sent("work-needed", 429), true)).toBe("unknown");
    expect(submissionVerdict(sent("ticket-spent", 409), true)).toBe("final");
    expect(submissionVerdict(new ApiError("network", "", 0), true)).toBe("unknown");
    // Not sent at all: nothing left the browser.
    expect(submissionVerdict(new ApiError("network", "", 0), false)).toBe("not-sent");
  });

  it("treats a group below the anonymity floor like any other failure before anything was sent", () => {
    expect(submissionVerdict({ code: "root-below-floor" }, false)).toBe("not-sent");
    // Refused by the site after sending, it is a refusal like any other.
    expect(submissionVerdict(sent("root-below-floor", 400), false)).toBe("final");
  });

  it("marks the refusals a later try may pass as transient", () => {
    expect(submissionVerdict(sent("rate-limited", 429), false)).toBe("transient");
    expect(submissionVerdict(sent("not-found", 404), false)).toBe("transient");
    expect(submissionVerdict(sent("petition-closed", 400), false)).toBe("final");
    expect(submissionVerdict(sent("busy", 503), false)).toBe("unknown");
  });
});
