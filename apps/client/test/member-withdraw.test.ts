// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));

import { ApiError, fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { sendMemberNotice } from "../src/lib/signing/member-withdraw.ts";
import type { PendingWithdrawal } from "../src/lib/signing/guest-withdraw.ts";

describe("sending a member's withdrawal from its email link", () => {
  const pending = (body?: unknown): PendingWithdrawal => ({
    kind: "member",
    petitionId: "p",
    slug: "p",
    eligibleGroup: "members",
    identitySecret: "secret",
    createdAt: Date.now(),
    completion: body === undefined ? {} : { body },
  });
  let sent: unknown[];
  const answering = (answer: () => unknown) =>
    useTransport({
      async request(_path, init) {
        sent.push(init.body);
        return answer();
      },
    });
  beforeEach(() => {
    device.clear();
    sent = [];
  });
  afterEach(() => useTransport(fetchTransport));

  it("replaces a kept body whose challenge expired with a fresh proof, and withdraws", async () => {
    answering(() => {
      throw new ApiError("challenge-invalid", "", 400);
    });
    const fresh: unknown[] = [];
    await sendMemberNotice("w", pending({ challenge: "old" }), async (keep) => {
      fresh.push(device.get("withdraw-pending:w"));
      await keep({ challenge: "new" });
    });
    expect(sent).toEqual([{ challenge: "old" }]);
    // The expired body was forgotten before the new proof was made.
    expect(fresh).toEqual([expect.objectContaining({ completion: { body: undefined } })]);
    expect(device.has("withdraw-pending:w")).toBe(false);
  });

  it("keeps the body on a failure that says nothing of the first request, and forgets one refused for good", async () => {
    const fresh = vi.fn();
    for (const failure of [new ApiError("network", "", 0), new ApiError("rate-limited", "", 429)]) {
      device.set("withdraw-pending:w", pending({ challenge: "kept" }));
      answering(() => {
        throw failure;
      });
      await expect(sendMemberNotice("w", pending({ challenge: "kept" }), fresh)).rejects.toBe(failure);
      expect(device.get("withdraw-pending:w")).toMatchObject({ completion: { body: { challenge: "kept" } } });
    }
    const closed = new ApiError("withdraw-not-allowed", "", 400);
    answering(() => {
      throw closed;
    });
    await expect(sendMemberNotice("w", pending({ challenge: "kept" }), fresh)).rejects.toBe(closed);
    expect(device.has("withdraw-pending:w")).toBe(false);
    expect(fresh).not.toHaveBeenCalled();
  });

  it("takes only the site's own acknowledgement as a filed notice", async () => {
    answering(() => ({ ok: true }));
    device.set("withdraw-pending:w", pending({ challenge: "kept" }));
    await expect(sendMemberNotice("w", pending({ challenge: "kept" }), vi.fn())).rejects.toMatchObject({
      code: "generic",
    });
    expect(device.get("withdraw-pending:w")).toMatchObject({ completion: { body: { challenge: "kept" } } });
  });
});
