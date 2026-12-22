// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "@petitions/crypto";
import type { UnlockedAccount } from "../src/lib/account/index.ts";

const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));

const { ApiError, useTransport } = await import("../src/lib/site/api.ts");
const { DraftStore } = await import("../src/lib/petitions/drafts.ts");
const { noteSignature } = await import("../src/lib/site/identified.ts");

describe("a background draft upload waits out the window after a signature", () => {
  const account = { accountId: "account", amk: randomBytes(32) } as unknown as UnlockedAccount;
  let requests: string[];
  const states: string[] = [];

  beforeEach(() => {
    store.clear();
    states.length = 0;
    requests = [];
    useTransport({
      async request(path, init) {
        requests.push(`${init.method} ${path}`);
        return { revision: requests.length };
      },
    });
  });

  it("stays on the device right after a signature; an explicit save still goes", async () => {
    await noteSignature();
    const drafts = new DraftStore<{ petitionId: string; title: string }>(account, { quietHours: 6 });
    await drafts.save({ petitionId: "p", title: "a" }, (state) => states.push(state), { sync: "background" });
    expect(requests).toEqual([]);
    expect(states).toEqual(["local"]);
    expect([...store.keys()].some((key) => key.startsWith("draft:account:p:"))).toBe(true);
    // An explicit save sends an identified request immediately.
    await drafts.save({ petitionId: "p", title: "b" }, (state) => states.push(state), { sync: "immediate" });
    expect(requests).toEqual(["PUT /api/account/blobs/draft/p"]);
  });

  it("goes in the background once the window has passed, or at once when the window is off", async () => {
    store.set("last-signature", Date.now() - 7 * 3_600_000);
    await new DraftStore<{ petitionId: string }>(account, { quietHours: 6 }).save(
      { petitionId: "p" },
      () => undefined,
      { sync: "background" },
    );
    expect(requests).toEqual(["PUT /api/account/blobs/draft/p"]);
    await noteSignature();
    await new DraftStore<{ petitionId: string }>(account, { quietHours: 0 }).save(
      { petitionId: "q" },
      () => undefined,
      { sync: "background" },
    );
    expect(requests).toEqual(["PUT /api/account/blobs/draft/p", "PUT /api/account/blobs/draft/q"]);
  });

  it("a held-back upload goes by itself once the window has passed, unless a newer save took over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    try {
      await noteSignature();
      const drafts = new DraftStore<{ petitionId: string; title: string }>(account, { quietHours: 6 });
      await drafts.save({ petitionId: "p", title: "a" }, (state) => states.push(state), { sync: "background" });
      await vi.advanceTimersByTimeAsync(5 * 3_600_000);
      expect(requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_600_000 + 2_000);
      expect(requests).toEqual(["PUT /api/account/blobs/draft/p"]);
      expect(states.at(-1)).toBe("synced");

      // Held back again by a new signature; a newer save replaces the held-back copy, and only it goes.
      requests.length = 0;
      await noteSignature();
      // Background saves are spaced 5 s apart: the clock moves while each one runs.
      const later = (title: string) => drafts.save({ petitionId: "p", title }, () => undefined, { sync: "background" });
      const b = later("b");
      await vi.advanceTimersByTimeAsync(3_600_000);
      await b;
      const c = later("c");
      await vi.advanceTimersByTimeAsync(5 * 3_600_000 + 15 * 60_000 + 2_000);
      await c;
      expect(requests).toEqual(["PUT /api/account/blobs/draft/p"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the save's caller about a conflict that the held-back upload meets once the window has passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    try {
      // Another tab or device writes the account's copy meanwhile: a ciphertext this store never wrote.
      useTransport({
        async request(path, init) {
          requests.push(`${init.method} ${path}`);
          if (init.method === "PUT") throw new ApiError("blob-conflict", "", 409);
          return { data: "b3RoZXI", revision: 7 };
        },
      });
      await noteSignature();
      const late: unknown[] = [];
      const drafts = new DraftStore<{ petitionId: string; title: string }>(account, { quietHours: 6 });
      await drafts.save({ petitionId: "p", title: "a" }, (state) => states.push(state), {
        sync: "background",
        onLateFailure: (error) => late.push(error),
      });
      expect(late).toEqual([]);
      await vi.advanceTimersByTimeAsync(6 * 3_600_000 + 2_000);
      expect(requests).toContain("PUT /api/account/blobs/draft/p");
      // The rest of the upload waits on nothing but the conflict's own reads.
      vi.useRealTimers();
      await vi.waitFor(() => expect(late).toHaveLength(1));
      expect(late[0]).toMatchObject({ code: "blob-conflict" });
      // The checkpoint stays saved on the device.
      expect(states).toEqual(["local"]);
      expect([...store.keys()].some((key) => key.startsWith("draft:account:p:"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
