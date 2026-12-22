// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalize,
  chainHash,
  fromBase64Url,
  fromHex,
  generateTicketKeyPair,
  GENESIS_HASH,
  LABELS,
  sha256,
  toBase64Url,
  toHex,
  utf8,
} from "@petitions/crypto";
import { MAX_LOG_PAGE_SIZE } from "@petitions/core/constants";
import { KEY_PURPOSES, keyName, type KeyPurpose } from "@petitions/core/key-purposes";
import { prepareTicket } from "../src/protocol/ticket.ts";

/** The protocol a ticket-key announcement carries, as far as the device's key checks read it. */
const KEY_SIZE = { ticketKeyBits: 3072 };

const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));
vi.mock("../src/lib/site/signing-worker-client.ts", () => ({
  prepareTicketInWorker: (...args: Parameters<typeof prepareTicket>) => prepareTicket(...args),
}));

const { useTransport } = await import("../src/lib/site/api.ts");
const { currentEpochKey, epochKeyById } = await import("../src/lib/membership/groups.ts");
const { admitIdentity, prepareAdmission } = await import("../src/lib/membership/admission.ts");
const { requestGuestWithdrawal } = await import("../src/lib/signing/guest-withdraw.ts");
const transparency = await import("../src/lib/site/transparency.ts");
const { logIndex, verifiedLog } = transparency;
// Each check below is a decision of its own: one snapshot of the log, and the lookup in it.
const epochKeyLogged = async (purpose: KeyPurpose, epochId: string, spki: Uint8Array) => {
  const log = await verifiedLog();
  return log !== undefined && transparency.epochKeyLogged(log, purpose, epochId, spki);
};
const loggedAnonymityFloor = async (now: Date) => {
  const log = await verifiedLog();
  return log && transparency.loggedAnonymityFloor(log, now);
};
const { withdrawalVersion } = await import("../src/lib/signing/petition-check.ts");

interface Entry {
  seq: number;
  kind: string;
  petitionId: string | null;
  payload: string;
  entryHash: string;
}

/** An entry's kind and petition beside its values, as the tests write them. */
type Flat = Record<string, unknown> & { kind: string; petitionId?: string | null };

/** Chains each entry as the site does: its kind's values under `data`. */
async function chain(bodies: Flat[]): Promise<Entry[]> {
  const entries: Entry[] = [];
  let previous: Uint8Array = GENESIS_HASH;
  for (const [index, { kind, petitionId = null, ...data }] of bodies.entries()) {
    const payload = canonicalize({ kind, petitionId, day: "2026-10-26", data });
    const hash = await chainHash(LABELS.transparencyLog, previous, utf8(payload));
    entries.push({ seq: index + 1, kind, petitionId, payload, entryHash: toHex(hash) });
    previous = hash;
  }
  return entries;
}

/** A chained entry back as the tests write it. */
const unchain = (entry: Entry): Flat => {
  const { kind, petitionId, data } = JSON.parse(entry.payload) as {
    kind: string;
    petitionId: string | null;
    data: Record<string, unknown>;
  };
  return { kind, petitionId, ...data };
};

describe("the device's verified index of the transparency log", () => {
  let served: Entry[];
  let requests: string[];
  /** The page size the site states; its pages hold two entries whatever it states. */
  let pageSize: number;
  // Ticket keys as an epoch holds them: the device checks each one's size against the size its epoch announces.
  let key: Uint8Array;
  let other: Uint8Array;
  let third: Uint8Array;
  beforeAll(async () => {
    const newKey = async () => (await generateTicketKeyPair()).publicKeySpki;
    [key, other, third] = [await newKey(), await newKey(), await newKey()];
  });
  /** A log of three entries whose second announces `ticketKey`. */
  const logAnnouncing = async (ticketKey: Uint8Array) =>
    chain([
      { kind: "group-root", groupId: "members", batchNo: 1 },
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(ticketKey)), protocol: KEY_SIZE },
      { kind: "group-root", groupId: "members", batchNo: 2 },
    ]);

  beforeEach(async () => {
    store.clear();
    requests = [];
    pageSize = 2;
    served = await logAnnouncing(key);
    useTransport({
      async request(path) {
        requests.push(path);
        const page = Number(new URL(path, "https://x").searchParams.get("page"));
        const entries = served.slice(page * 2, page * 2 + 2);
        return { page, pageSize, entries, next: entries.length === 2 ? page + 1 : null };
      },
    });
  });

  it("accepts only the announced key, and later reads just the new entries", async () => {
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
    expect(await epochKeyLogged("ticket", "2026-10-29", key)).toBe(false);
    expect(requests.slice(0, 2)).toEqual(["/api/transparency?page=0", "/api/transparency?page=1"]);
    requests = [];
    served.push(...(await chain([...served.map(unchain), { kind: "group-root", batchNo: 3 }])).slice(3));
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    // Starts at the page holding the cached head, to check that it is still there.
    expect(requests).toEqual(["/api/transparency?page=1", "/api/transparency?page=2"]);
  });

  it("refuses a log that was rolled back or rewritten since this device read it", async () => {
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    const cached = structuredClone(store.get(logIndex.prefix));
    served = served.slice(0, 2);
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
    store.set(logIndex.prefix, cached);
    served = await logAnnouncing(other);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
  });

  it("goes on from a full re-read that still holds its saved head, when the site changed its page size", async () => {
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    pageSize = 3;
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    // The same first entry and another head where the saved one was: rewritten, and refused.
    served = await logAnnouncing(other);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
  });

  it.each([0, 0.5, NaN, -2, MAX_LOG_PAGE_SIZE + 1])(
    "refuses a page size of %d, which no log has, and the rewritten log served after it",
    async (stated) => {
      expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
      const cached = structuredClone(store.get(logIndex.prefix));
      pageSize = stated;
      expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
      pageSize = 2;
      served = await logAnnouncing(other);
      expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
      expect(store.get(logIndex.prefix)).toEqual(cached);
    },
  );

  it("refuses the log of a cached index whose head it cannot check, and starts over only on another log", async () => {
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    const cached = { ...(store.get(logIndex.prefix) as object), pageSize: 0 };
    store.set(logIndex.prefix, cached);
    served = await logAnnouncing(other);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
    expect(store.get(logIndex.prefix)).toEqual(cached);
    // Another first entry: a new deployment's log, which gets an index of its own.
    served = await chain([
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(other)), protocol: KEY_SIZE },
    ]);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(true);
  });

  it("keeps its verified head when the site serves an empty log", async () => {
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    const cached = structuredClone(store.get(logIndex.prefix)) as { seq: number; genesis: string };
    expect(cached.seq).toBe(3);
    // An empty log is not "another log": it names none, so it cannot replace the one this device verified.
    served = [];
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
    expect(store.get(logIndex.prefix)).toEqual(cached);
    // The same log back: still recognized from the kept head, so a later rollback is still caught.
    served = await chain([
      { kind: "group-root", groupId: "members", batchNo: 1 },
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)), protocol: KEY_SIZE },
    ]);
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
  });

  it("passes over an entry it cannot read, which still chains, and refuses one its outer row relabels", async () => {
    const ticketKey = {
      kind: "ticket-key",
      epochId: "2026-10-22",
      publicKeyHash: toHex(await sha256(key)),
      protocol: KEY_SIZE,
    };
    served = await chain([{ kind: "group-root", groupId: "members", batchNo: 1 }, ticketKey]);
    // The second key announcement puts its values at the top level of the payload.
    const payload = canonicalize({ ...ticketKey, publicKeyHash: toHex(await sha256(other)), petitionId: null });
    const hash = await chainHash(LABELS.transparencyLog, fromHex(served[1]!.entryHash), utf8(payload));
    served.push({ seq: 3, kind: "ticket-key", petitionId: null, payload, entryHash: toHex(hash) });
    const last = canonicalize({ kind: "group-root", petitionId: null, day: "2026-10-26", data: {} });
    const lastHash = await chainHash(LABELS.transparencyLog, hash, utf8(last));
    served.push({ seq: 4, kind: "group-root", petitionId: null, payload: last, entryHash: toHex(lastHash) });
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    expect((store.get(logIndex.prefix) as { seq: number }).seq).toBe(4);

    store.clear();
    served[0] = { ...served[0]!, kind: "limits" };
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
  });

  it("reads an entry saying the site was restored with rescue options, and what follows it", async () => {
    const ticketKey = {
      kind: "ticket-key",
      epochId: "2026-10-22",
      publicKeyHash: toHex(await sha256(key)),
      protocol: KEY_SIZE,
    };
    const recovered = { kind: "recovered", previousSeq: 1, rescues: ["log", "epochs"] };
    served = await chain([{ kind: "group-root", groupId: "members", batchNo: 1 }, recovered, ticketKey]);
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    expect((store.get(logIndex.prefix) as { seq: number }).seq).toBe(3);
  });

  it("refuses a key announced twice for one epoch", async () => {
    served = await chain([
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)), protocol: KEY_SIZE },
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(other)), protocol: KEY_SIZE },
    ]);
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
  });

  it("accepts a key only at the size its epoch announces, and only a size the protocol allows", async () => {
    const announcing = async (protocol: object) =>
      chain([{ kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)), protocol }]);
    for (const protocol of [{ ticketKeyBits: 4096 }, { ticketKeyBits: "3072" }, {}]) {
      served = await announcing(protocol);
      store.clear();
      expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(false);
    }
    const small = await crypto.subtle.generateKey(
      { name: "RSA-PSS", modulusLength: 2048, publicExponent: Uint8Array.from([1, 0, 1]), hash: "SHA-384" },
      true,
      ["sign", "verify"],
    );
    const smallKey = new Uint8Array(await crypto.subtle.exportKey("spki", small.publicKey));
    served = await chain([
      {
        kind: "ticket-key",
        epochId: "2026-10-22",
        publicKeyHash: toHex(await sha256(smallKey)),
        protocol: { ticketKeyBits: 2048 },
      },
    ]);
    store.clear();
    expect(await epochKeyLogged("ticket", "2026-10-22", smallKey)).toBe(false);
  });

  it("keeps admission keys apart from ticket keys", async () => {
    served = await chain([
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)), protocol: KEY_SIZE },
      { kind: "admission-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(other)) },
    ]);
    expect(await epochKeyLogged("admission", "2026-10-22", other)).toBe(true);
    expect(await epochKeyLogged("admission", "2026-10-22", key)).toBe(false);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
    served = await chain([
      { kind: "admission-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(other)) },
      { kind: "admission-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)) },
    ]);
    store.clear();
    expect(await epochKeyLogged("admission", "2026-10-22", other)).toBe(false);
  });

  it("keeps each guest key apart from the others and from the ticket key", async () => {
    served = await chain([
      { kind: "ticket-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(key)), protocol: KEY_SIZE },
      { kind: "guest-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(other)) },
      { kind: "guest-withdrawal-key", epochId: "2026-10-22", publicKeyHash: toHex(await sha256(third)) },
    ]);
    expect(await epochKeyLogged("guest", "2026-10-22", other)).toBe(true);
    expect(await epochKeyLogged("guest-withdrawal", "2026-10-22", third)).toBe(true);
    expect(await epochKeyLogged("guest", "2026-10-22", third)).toBe(false);
    expect(await epochKeyLogged("guest-withdrawal", "2026-10-22", other)).toBe(false);
    expect(await epochKeyLogged("admission", "2026-10-22", other)).toBe(false);
    expect(await epochKeyLogged("ticket", "2026-10-22", other)).toBe(false);
  });

  it("gives a withdrawal its version from the log alone", async () => {
    const logged = "ab".repeat(32);
    served = await chain([{ kind: "publish", petitionId: "p1", versionHash: logged }]);
    expect(await withdrawalVersion("p1")).toBe(logged);
    // Another petition, or one whose publication awaits its slot: no version to withdraw against.
    expect(await withdrawalVersion("p2")).toBeUndefined();
    // Published twice in the log: a contradiction.
    store.clear();
    served = await chain([
      { kind: "publish", petitionId: "p1", versionHash: logged },
      { kind: "publish", petitionId: "p1", versionHash: "cd".repeat(32) },
    ]);
    expect(await withdrawalVersion("p1")).toBeUndefined();
  });

  it("reads a log whose ids are names every object has", async () => {
    const logged = "ab".repeat(32);
    served = await chain([
      { kind: "publish", petitionId: "constructor", versionHash: logged },
      { kind: "group-renewal", family: "toString", opened: "g1" },
      { kind: "group-renewal", family: "toString", opened: "g2" },
    ]);
    expect(await withdrawalVersion("constructor")).toBe(logged);
    expect((await verifiedLog())?.generations["toString"]?.opened).toEqual(["g1", "g2"]);
  });

  it("takes the floor only from the active logged epoch, including at its boundary", async () => {
    const first = {
      kind: "ticket-key",
      epochId: "first",
      publicKeyHash: "a",
      issueFrom: "2026-10-01T00:00:00Z",
      issueUntil: "2026-10-08T00:00:00Z",
      protocol: { anonymityFloor: 50 },
    };
    const second = {
      ...first,
      epochId: "second",
      publicKeyHash: "b",
      issueFrom: first.issueUntil,
      issueUntil: "2026-10-15T00:00:00Z",
      protocol: { anonymityFloor: 100 },
    };
    served = await chain([first, second]);
    expect(await loggedAnonymityFloor(new Date("2026-10-07T23:59:59Z"))).toBe(50);
    expect(await loggedAnonymityFloor(new Date(first.issueUntil))).toBe(100);
    expect(await loggedAnonymityFloor(new Date(second.issueUntil))).toBeUndefined();
    for (const bad of [
      [first, { ...first, protocol: { anonymityFloor: 2 } }],
      [first, { ...first, epochId: "overlap" }],
      [{ ...first, protocol: {} }],
      [{ ...first, protocol: { anonymityFloor: 1 } }],
      [{ ...first, protocol: { anonymityFloor: "50" } }],
      [{ ...first, protocol: { anonymityFloor: 2.5 } }],
    ]) {
      store.clear();
      served = await chain(bad);
      expect(await loggedAnonymityFloor(new Date(first.issueFrom))).toBeUndefined();
    }
    store.clear();
    served = await chain([first]);
    expect(await loggedAnonymityFloor(new Date(first.issueFrom))).toBe(50);
    served = [];
    expect(await loggedAnonymityFloor(new Date(first.issueFrom))).toBeUndefined();
  });

  it("reads the active epoch's floor past a conflict in an earlier epoch, and fails closed on one now", async () => {
    const old = {
      kind: "ticket-key",
      epochId: "old",
      publicKeyHash: "a",
      issueFrom: "2026-09-01T00:00:00Z",
      issueUntil: "2026-09-08T00:00:00Z",
      protocol: { anonymityFloor: 50 },
    };
    const current = {
      ...old,
      epochId: "current",
      publicKeyHash: "c",
      issueFrom: "2026-10-01T00:00:00Z",
      issueUntil: "2026-10-08T00:00:00Z",
    };
    served = await chain([old, { ...old, publicKeyHash: "b" }, current]);
    expect(await loggedAnonymityFloor(new Date(current.issueFrom))).toBe(50);
    store.clear();
    served = await chain([old, current, { ...current, publicKeyHash: "d" }]);
    expect(await loggedAnonymityFloor(new Date(current.issueFrom))).toBeUndefined();
  });

  it("keeps every window a conflicting epoch was announced with, so one that reaches now still fails closed", async () => {
    const conflicted = {
      kind: "ticket-key",
      epochId: "conflicted",
      publicKeyHash: "a",
      issueFrom: "2026-10-01T00:00:00Z",
      issueUntil: "2026-10-08T00:00:00Z",
      protocol: { anonymityFloor: 50 },
    };
    const other = { ...conflicted, epochId: "other", publicKeyHash: "b", protocol: { anonymityFloor: 100 } };
    // The second announcement of "conflicted" names a window long over: the first one still reaches now.
    const moved = {
      ...conflicted,
      publicKeyHash: "c",
      issueFrom: "2026-01-01T00:00:00Z",
      issueUntil: "2026-01-08T00:00:00Z",
    };
    served = await chain([conflicted, other, moved]);
    expect(await loggedAnonymityFloor(new Date(conflicted.issueFrom))).toBeUndefined();
  });

  it("never replaces a newer verified head with an older one that another tab finished later", async () => {
    let older: Entry[] | undefined;
    let release!: () => void;
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    useTransport({
      async request(path) {
        let view = older ?? served;
        if (older && path.endsWith("page=0")) {
          arrived();
          await held;
          view = older;
        }
        const page = Number(new URL(path, "https://x").searchParams.get("page"));
        const entries = view.slice(page * 2, page * 2 + 2);
        return { page, pageSize: 2, entries, next: entries.length === 2 ? page + 1 : null };
      },
    });
    // One tab starts reading the log as it is (three entries) and waits for its first page.
    older = served.slice();
    const slow = epochKeyLogged("ticket", "2026-10-22", key);
    await waiting;
    // Meanwhile the log grows, and another tab reads it to the end.
    older = undefined;
    served = await chain([...served.map(unchain), { kind: "group-root", batchNo: 3 }]);
    expect(await epochKeyLogged("ticket", "2026-10-22", key)).toBe(true);
    expect((store.get(logIndex.prefix) as { seq: number }).seq).toBe(4);
    // The first tab finishes on what it read.
    older = served.slice(0, 3);
    release();
    expect(await slow).toBe(true);
    expect((store.get(logIndex.prefix) as { seq: number }).seq).toBe(4);
  });

  it("refuses an epoch announcement without authenticated protocol parameters", async () => {
    const key = {
      kind: "ticket-key",
      epochId: "incomplete",
      publicKeyHash: "a",
      issueFrom: "2026-10-01T00:00:00Z",
      issueUntil: "2026-10-08T00:00:00Z",
    };
    served = await chain([key]);
    expect(await loggedAnonymityFloor(new Date(key.issueFrom))).toBeUndefined();
  });

  it("carries each petition's public moderation decisions, so the author learns of them anonymously (3.5)", async () => {
    served = await chain([
      { kind: "moderation", petitionId: "p1", action: "unpublish", category: "under-review" },
      { kind: "moderation", petitionId: "p2", action: "block", category: "spam" },
      { kind: "moderation", petitionId: "p1", action: "republish", category: null },
    ]);
    const log = (await verifiedLog())!;
    expect(log.moderation["p1"]).toEqual([
      { day: "2026-10-26", action: "unpublish", category: "under-review", automated: false },
      { day: "2026-10-26", action: "republish", category: null, automated: false },
    ]);
    expect(log.moderation["p3"]).toBeUndefined();
    expect(requests.every((path) => path.startsWith("/api/transparency"))).toBe(true);
  });
});

describe("the epoch whose keys the device uses", () => {
  /** An epoch as the site serves it, with a key of its own for each purpose. */
  const epoch = async (epochId: string, issueFrom: string, issueUntil: string) => ({
    epochId,
    issueFrom,
    issueUntil,
    redeemUntil: issueUntil,
    destroyed: false,
    keys: Object.fromEntries(
      await Promise.all(
        KEY_PURPOSES.map(async (purpose) => [purpose, toBase64Url((await generateTicketKeyPair()).publicKeySpki)]),
      ),
    ) as Record<KeyPurpose, string>,
  });
  type Epoch = Awaited<ReturnType<typeof epoch>>;
  let old: Epoch;
  let current: Epoch;
  let next: Epoch;
  let posted: unknown[];

  beforeAll(async () => {
    old = await epoch("old", "2000-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
    current = await epoch("current", old.issueUntil, "2100-01-01T00:00:00.000Z");
    next = await epoch("next", current.issueUntil, "2200-01-01T00:00:00.000Z");
  });

  /** The site: its log announces each key of the `announced` epochs with its window, and it serves `keys`. */
  async function site(announced: Epoch[], keys: Epoch[]) {
    const entries = await chain(
      await Promise.all(
        announced.flatMap(({ epochId, issueFrom, issueUntil, keys }) =>
          KEY_PURPOSES.map(async (purpose) => ({
            kind: keyName(purpose),
            epochId,
            issueFrom,
            issueUntil,
            publicKeyHash: toHex(await sha256(fromBase64Url(keys[purpose]))),
            ...(purpose === "ticket" && { protocol: KEY_SIZE }),
          })),
        ),
      ),
    );
    store.clear();
    posted = [];
    useTransport({
      async request(path, init) {
        if (path === "/api/tickets/keys") return { keys };
        if (init.method === "POST") posted.push(init.body);
        return { pageSize: 100, entries, next: null };
      },
    });
  }

  it("is the one the log announces as issuing now, with each purpose's announced key", async () => {
    await site([old, current, next], [old, current, next]);
    const issuing = (await currentEpochKey())!;
    expect(issuing).toMatchObject({
      epochId: "current",
      issueFrom: new Date(current.issueFrom),
      issueUntil: new Date(current.issueUntil),
    });
    for (const purpose of KEY_PURPOSES) expect(issuing.keys[purpose]).toEqual(fromBase64Url(current.keys[purpose]));
  });

  it("comes without a key the log does not announce for its purpose, whichever way the epoch is found", async () => {
    const handed = toBase64Url((await generateTicketKeyPair()).publicKeySpki);
    // The site's own key for one purpose, and the epoch's ticket key served as its guest key.
    const swapped = { ...current, keys: { ...current.keys, admission: handed, guest: current.keys.ticket } };
    await site([old, current, next], [old, swapped]);
    for (const found of [await currentEpochKey(), await epochKeyById("current")]) {
      expect(Object.keys(found!.keys).sort()).toEqual(["guest-withdrawal", "ticket"]);
      expect(found!.keys.ticket).toEqual(fromBase64Url(current.keys.ticket));
    }
    // No admission is prepared or sent under the key the site handed over.
    const issuing = (await currentEpochKey())!;
    const unlogged = { code: "ticket-key-unlogged" };
    await expect(prepareAdmission(issuing, "1")).rejects.toMatchObject(unlogged);
    await expect(admitIdentity({ commitment: "1" } as never, issuing, "")).rejects.toMatchObject(unlogged);
    // An epoch a ticket was issued in is found after it stopped issuing, with its announced keys.
    expect((await epochKeyById("old"))!.keys.guest).toEqual(fromBase64Url(old.keys.guest));
    expect(await epochKeyById("never")).toBeUndefined();
    // No verified log: the epoch is served, and none of its keys is taken.
    useTransport({
      async request(path) {
        return path === "/api/tickets/keys" ? { keys: [old] } : { pageSize: 0, entries: [], next: null };
      },
    });
    expect((await epochKeyById("old"))!.keys).toEqual({});
    expect(await currentEpochKey()).toBeUndefined();
  });

  it("is never another announced epoch that the site serves as issuing now", async () => {
    // The next epoch, announced ahead, or the last one: either would hold this browser's tickets alone.
    for (const other of [next, old]) {
      const handed = { ...other, issueFrom: current.issueFrom, issueUntil: current.issueUntil };
      await site([old, current, next], [handed]);
      expect(await currentEpochKey()).toBeUndefined();
      await site([old, current, next], [handed, current]);
      expect((await currentEpochKey())?.epochId).toBe("current");
    }
  });

  it("is refused when the site serves it with another window than the announced one", async () => {
    for (const altered of [{ issueFrom: old.issueFrom }, { issueUntil: next.issueUntil }]) {
      await site([old, current, next], [old, { ...current, ...altered }, next]);
      expect(await currentEpochKey()).toBeUndefined();
    }
  });

  it("is refused when the log announces none issuing now, or more than one", async () => {
    await site([old, next], [old, current, next]);
    expect(await currentEpochKey()).toBeUndefined();
    await site([current, { ...next, issueFrom: current.issueFrom }], [current, next]);
    expect(await currentEpochKey()).toBeUndefined();
  });

  it("a guest's withdrawal email asks for a ticket of that epoch, and for none of an epoch handed to it", async () => {
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    const page = { petitionId: "p-1", slug: "peticao-p-1" };
    await site([old, current, next], [old, current, next]);
    await requestGuestWithdrawal(page, "ana@example.org", false);
    expect(posted).toEqual([expect.objectContaining({ epochId: "current" })]);
    await site([old, current, next], [{ ...next, issueFrom: current.issueFrom }]);
    await expect(requestGuestWithdrawal(page, "ana@example.org", false)).rejects.toMatchObject({
      code: "ticket-key-unlogged",
    });
    expect(posted).toEqual([]);
  });
});
