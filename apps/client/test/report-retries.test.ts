// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomBytes, toBase64Url } from "@petitions/crypto";
const device = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(device));
vi.mock("../src/lib/membership/prover.ts", () => ({ commitmentFor: async () => "commitment" }));
vi.mock("../src/lib/membership/groups.ts", () => ({
  inGroup: async () => true,
  proveMembership: async (_family: string, _commitment: string, statement: { scope: Uint8Array }) => ({
    merkleTreeRoot: "root",
    scope: toBase64Url(statement.scope),
  }),
}));
import { ApiError, fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { sendReport } from "../src/lib/moderation/report.ts";
import type { UnlockedAccount } from "../src/lib/account/index.ts";

const unlocked = { accountId: "account", keyring: { identitySecret: toBase64Url(randomBytes(32)) } } as UnlockedAccount;
const page = { reportsPerDay: 3, treeDepth: 20, artifacts: { wasm: "", zkey: "" } };
const report = { slug: "uma-peticao", reason: "spam", details: "" };
// Recent days: the device keeps a day's slot hint for a week.
const [today, tomorrow, later] = [0, 1, 2].map((days) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10),
);

/** The site: a challenge per request for one, and the answers given in turn to each report, recorded with their slot. */
function site(answers: (string | undefined)[], days = [today]) {
  const posts: { slot: number; challenge: string; day: string }[] = [];
  let challenges = 0;
  useTransport({
    async request(path, init) {
      if (path.endsWith("/challenge")) {
        const day = days[Math.min(challenges, days.length - 1)]!;
        return { challenge: toBase64Url(new Uint8Array(32).fill(++challenges)), day };
      }
      posts.push(init.body as (typeof posts)[number]);
      const code = answers.shift();
      if (code) throw new ApiError(code, "", 400);
      return { ok: true };
    },
  });
  return posts;
}
beforeEach(() => device.clear());
afterEach(() => useTransport(fetchTransport));

it("skips a slot another device used, with the same challenge, and remembers the next one", async () => {
  const posts = site(["report-slot-used", undefined]);
  await sendReport(page, unlocked, report);
  expect(posts.map((post) => post.slot)).toEqual([0, 1]);
  expect(posts[1]!.challenge).toBe(posts[0]!.challenge);
  // The next report on this device starts where this one ended.
  const next = site([undefined]);
  await sendReport(page, unlocked, report);
  expect(next.map((post) => post.slot)).toEqual([2]);
});

it("asks for a new challenge when the day changed, and starts that day's slots from the first", async () => {
  device.set("report-slot:account", { day: today, next: 2 });
  const posts = site(["report-day-changed", undefined], [today, tomorrow]);
  await sendReport(page, unlocked, report);
  expect(posts.map((post) => [post.day, post.slot])).toEqual([
    [today, 2],
    [tomorrow, 0],
  ]);
  expect(posts[1]!.challenge).not.toBe(posts[0]!.challenge);
});

it("asks for a new day's challenge once, and passes on a second day change rather than trying forever", async () => {
  const posts = site(Array(5).fill("report-day-changed"), [today, tomorrow, later]);
  await expect(sendReport(page, unlocked, report)).rejects.toMatchObject({ code: "report-day-changed" });
  expect(posts.map((post) => post.day)).toEqual([today, tomorrow]);
});

it("says when every slot of the day is used, and does not try again that day", async () => {
  const posts = site(["report-slot-used", "report-slot-used", "report-slot-used"]);
  await expect(sendReport(page, unlocked, report)).rejects.toMatchObject({ code: "report-limit" });
  expect(posts).toHaveLength(3);
  const again = site([]);
  await expect(sendReport(page, unlocked, report)).rejects.toMatchObject({ code: "report-limit" });
  expect(again).toHaveLength(0);
});

it("opens the privacy window before sending, as a signature does", async () => {
  let markedFirst = false;
  useTransport({
    async request(path) {
      if (path.endsWith("/challenge")) return { challenge: toBase64Url(new Uint8Array(32)), day: today };
      markedFirst = device.has("last-signature");
      return { ok: true };
    },
  });
  await sendReport(page, unlocked, report);
  // Background identified work (the check-in, draft uploads) waits out the window after an anonymous send.
  expect(markedFirst).toBe(true);
});

it("passes other refusals on unchanged", async () => {
  site(["proof-invalid"]);
  await expect(sendReport(page, unlocked, report)).rejects.toMatchObject({ code: "proof-invalid" });
});
