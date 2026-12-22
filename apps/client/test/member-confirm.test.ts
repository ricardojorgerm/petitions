// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomBytes, toBase64Url, toHex } from "@petitions/crypto";

const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));

import { ApiError, fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { confirmMember } from "../src/lib/signing/member-confirm.ts";
import type { PendingSignature } from "../src/lib/signing/confirmation.ts";
import type { SubmissionBody } from "../src/protocol/submission-body.ts";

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
// Shorter than the device keeps a link (72 hours), so a link can outlive its time and still be read.
const page = { pendingSignatureHours: 48, submitDelaySeconds: { min: 0, max: 0 } } as never;
const link = (pendingId: string, fields: Partial<PendingSignature>) =>
  ({
    kind: "member",
    pendingId,
    accountId: "account",
    petitionId: "petition",
    slug: "petition",
    title: "Petition",
    eligibleGroup: "members",
    versionHash: "",
    ciphertext: "",
    ciphertextHash: toBase64Url(randomBytes(32)),
    ticket: { epochId: "2026-10-22", salt: "", token: "", inverse: "", randomizer: "", blinded: "" },
    identitySecret: "",
    documentSnapshot: "{}",
    createdAt: Date.now(),
    receiptCapsule: { accountId: "account", data: "", expiresAt: Date.now() + 86_400_000 },
    ...fields,
  }) as PendingSignature;

let answer: () => unknown;
let posts: number;
beforeEach(() => {
  device.clear();
  posts = 0;
  useTransport({
    async request(path) {
      if (path.includes("submissions-log")) return { entries: [], next: null };
      posts++;
      return answer();
    },
  });
});
afterEach(() => useTransport(fetchTransport));

it("sends a kept body again after the link's time ran out, since it may already count", async () => {
  device.set("pending:a", link("a", { body, createdAt: Date.now() - 50 * 3600_000 }));
  answer = () => ({ status: "received" });
  expect(await confirmMember("a", undefined, page, {} as never)).toMatchObject({ outcome: "received" });
  expect(posts).toBe(1);
  expect(device.has("pending:a")).toBe(false);
});

it("forgets a kept body refused for good, and gives the link it replaced its turn back", async () => {
  const sent = link("a", { body });
  device.set("pending:a", sent);
  device.set("pending:b", link("b", { superseded: toHex(Buffer.from(sent.ciphertextHash, "base64url")) }));
  answer = () => {
    throw new ApiError("ticket-spent", "", 409);
  };
  expect(await confirmMember("a", undefined, page, {} as never)).toMatchObject({ outcome: "refused" });
  expect(device.has("pending:a")).toBe(false);
  expect(device.get("pending:b")).not.toHaveProperty("superseded");
  // Opening the other link now finds it no longer replaced.
  expect(await confirmMember("b", undefined, page, {} as never)).not.toMatchObject({ outcome: "already-signed" });
});

it("sends a kept body again even when another link was marked as sent first: the body may already count", async () => {
  device.set("pending:a", link("a", { body, superseded: toHex(randomBytes(32)) }));
  answer = () => ({ status: "received" });
  expect(await confirmMember("a", undefined, page, {} as never)).toMatchObject({ outcome: "received" });
  expect(posts).toBe(1);
});

it("keeps a kept body whose answer was lost, for the next try", async () => {
  device.set("pending:a", link("a", { body }));
  answer = () => {
    throw new ApiError("network", "", 0);
  };
  expect(await confirmMember("a", undefined, page, {} as never)).toMatchObject({ outcome: "unknown" });
  expect(device.get("pending:a")).toMatchObject({ body });
});

it("says a link past its time expired, with the petition to go back to", async () => {
  device.set("pending:a", link("a", { createdAt: Date.now() - 50 * 3600_000 }));
  expect(await confirmMember("a", undefined, page, {} as never)).toEqual({ outcome: "expired", slug: "petition" });
  expect(posts).toBe(0);
});
