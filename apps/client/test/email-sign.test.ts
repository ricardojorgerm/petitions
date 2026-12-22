// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Once the site has accepted the email request, a failing step on this device must not read as a failed request. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  posts: 0,
  settled: [] as string[],
  shown: [] as string[],
  settleFails: false,
  /** The epoch's ticket key, when the log announces it. */
  keys: { ticket: new Uint8Array(4), guest: new Uint8Array(4) } as { ticket?: Uint8Array; guest?: Uint8Array },
  /** The site's answers to the next email requests, as error codes; none is an acceptance. */
  refusals: [] as string[],
  /** The week each email request asked a ticket for. */
  weeks: [] as string[],
  /** Whether the log announces a week for the device's own time. */
  week: true,
  /** When the week of 23 November ends and that of 30 November begins, by the device's clock. */
  changeover: 0,
}));
const element = (id: string) => ({ id, value: "ana@example.test", checked: false, focus: () => undefined });
vi.stubGlobal("document", { documentElement: { lang: "en" } });
vi.mock("../src/lib/site/dom.ts", () => ({
  byId: (id: string) => element(id),
  hide: () => undefined,
  show: (target: { id: string }) => calls.shown.push(target.id),
  status: () => undefined,
}));
vi.mock("../src/lib/site/api.ts", async (original) => {
  const api = await original<typeof import("../src/lib/site/api.ts")>();
  const post = async (_path: string, body: { epochId: string }) => {
    calls.posts++;
    calls.weeks.push(body.epochId);
    const refused = calls.refusals.shift();
    if (refused) throw new api.ApiError(refused, "", 409);
    return { status: "queued" };
  };
  return { ...api, post, postUniform: post };
});
vi.mock("../src/lib/membership/prover.ts", () => ({ commitmentFor: async () => "commitment" }));
vi.mock("../src/lib/site/signing-worker-client.ts", () => ({
  prepareTicketInWorker: async (input: { epochId: string }) => ({
    epochId: input.epochId,
    blinded: new Uint8Array(8),
    salt: new Uint8Array(8),
    randomizer: new Uint8Array(8),
    blindingState: {},
    token: new Uint8Array(8),
  }),
}));
vi.mock("../src/lib/membership/admission.ts", () => ({ prepareAdmission: async () => undefined }));
vi.mock("../src/lib/membership/groups.ts", () => ({
  // The week the log announces for a time: the device's own, when none is given.
  currentEpochKey: async (at = new Date()) => {
    const later = at.getTime() >= calls.changeover;
    const issueFrom = calls.changeover - (later ? 0 : 7 * 86_400_000);
    return calls.week
      ? {
          epochId: later ? "2026-11-30" : "2026-11-23",
          issueFrom: new Date(issueFrom),
          issueUntil: new Date(issueFrom + 7 * 86_400_000),
          keys: calls.keys,
        }
      : undefined;
  },
  inGroup: async () => true,
}));
vi.mock("../src/protocol/record.ts", () => ({
  sealSignerRecord: async () => ({ ciphertext: new Uint8Array(4), ciphertextHash: new Uint8Array(32) }),
}));
vi.mock("../src/lib/sharing/sharing.ts", () => ({ bindSharing: () => undefined }));
vi.mock("../src/lib/signing/state.ts", () => ({
  sealReceiptCapsule: async () => "capsule",
  startAttempt: async () => undefined,
  pendingKey: (id: string) => `pending:${id}`,
  settleAttempt: async (_unlocked: unknown, _hash: string, outcome: string) => {
    calls.settled.push(outcome);
    if (calls.settleFails && outcome === "awaiting-email") throw new Error("device store unavailable");
  },
}));
vi.mock("../src/lib/site/device-store.ts", async () => ({
  ...(await import("./device-memory.ts")).memoryDeviceStore(new Map()),
  putRecord: async () => undefined,
}));
vi.mock("../src/protocol/ticket.ts", () => ({ storeTicket: () => ({}) }));
vi.mock("../src/pages/sign/allowance.ts", () => ({
  resolveExistingSignatureAttempt: async () => false,
  receiptFor: () => ({ ciphertextHash: "hash" }),
}));
vi.mock("../src/pages/sign/context.ts", () => ({
  data: { rpId: "localhost", eligibleGroup: "g", slug: "s", title: "T" },
  t: { locale: "pt-PT", t: (key: string) => key },
  state: {
    fresh: false,
    // Unlocked by the page's passkey prompt before the email step.
    unlocked,
    verified: { petitionId: "p", versionHash: new Uint8Array(32), document: {} },
    sealed: { ciphertext: new Uint8Array(4), ciphertextHash: new Uint8Array(32) },
    record: {},
  },
  finish: () => undefined,
  goToStep: () => undefined,
}));
const unlocked = { accountId: "a", keyring: { identitySecret: "AAAA" } };

const { signWithEmail } = await import("../src/pages/sign/email.ts");
const { signAsGuest } = await import("../src/pages/sign/guest.ts");

describe("signing by email after the site accepted the request", () => {
  beforeEach(() => {
    calls.posts = 0;
    calls.settled = [];
    calls.shown = [];
    calls.weeks = [];
    // The device's clock says the week of 23 November has a minute left.
    calls.changeover = Date.now() + 60_000;
  });
  it.each([
    ["a member", signWithEmail],
    ["a guest", signAsGuest],
  ])("asks once more for %s, for the week next to the device's, when the site is in another week", async (_, sign) => {
    // A clock that is slow: the site is already in the next week.
    calls.refusals = ["epoch-changed"];
    await sign();
    expect([calls.weeks, calls.shown]).toEqual([["2026-11-23", "2026-11-30"], ["waiting"]]);
    // A clock that is fast, a minute into a week the site has not begun: the week before.
    calls.changeover = Date.now() - 60_000;
    calls.weeks = [];
    calls.refusals = ["epoch-changed"];
    await sign();
    expect([calls.weeks, calls.shown]).toEqual([
      ["2026-11-30", "2026-11-23"],
      ["waiting", "waiting"],
    ]);
    // Once only: a second refusal is said.
    calls.weeks = [];
    calls.refusals = ["epoch-changed", "epoch-changed"];
    await expect(sign()).rejects.toMatchObject({ code: "epoch-changed" });
    expect(calls.weeks).toHaveLength(2);
    calls.refusals = [];
  });
  it("says signing by email is not available when the log announces no week for now", async () => {
    calls.week = false;
    await expect(signWithEmail()).rejects.toMatchObject({ message: "sign.guest.notReady" });
    calls.week = true;
    expect(calls.posts).toBe(0);
  });
  it("shows the waiting view, as when every step succeeds", async () => {
    calls.settleFails = false;
    await signWithEmail();
    expect([calls.posts, calls.shown]).toEqual([1, ["waiting"]]);
  });
  it("asks for no ticket under a key the log does not announce", async () => {
    const announced = calls.keys;
    calls.keys = {};
    await expect(signWithEmail()).rejects.toMatchObject({ code: "ticket-key-unlogged" });
    calls.keys = announced;
    expect([calls.posts, calls.shown]).toEqual([0, []]);
  });
  it("still shows the waiting view when this device fails to record the attempt, and does not throw", async () => {
    calls.settleFails = true;
    await expect(signWithEmail()).resolves.toBeUndefined();
    expect(calls.settled).toEqual(["awaiting-email"]);
    expect([calls.posts, calls.shown]).toEqual([1, ["waiting"]]);
  });
});
