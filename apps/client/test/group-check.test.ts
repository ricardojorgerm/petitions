// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalBytes,
  canonicalize,
  chainHash,
  GENESIS_HASH,
  labelledHash,
  LABELS,
  toHex,
  utf8,
} from "@petitions/crypto";
import { groupRoot, identityCommitment } from "@petitions/crypto/semaphore-identity";

const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));
vi.mock("../src/lib/membership/prover.ts", () => ({ rootOf: async (commitments: string[]) => groupRoot(commitments) }));

const { useTransport } = await import("../src/lib/site/api.ts");
const { logIndex } = await import("../src/lib/site/transparency.ts");
const { keepPrivateView, loadGroup, proveInGroup } = await import("../src/lib/membership/groups.ts");

const member = (n: number) => identityCommitment(new Uint8Array(32).fill(n));
interface Operation {
  batchNo: number;
  added: string[];
  root: string;
  size: number;
  slot: number;
}

/** A tiny honest site: numbered changes, slot entries for the first `loggedThrough`, and the log. */
function site(changes: { added: string[] }[], loggedThrough: number) {
  const leaves: string[] = [];
  const operations: Operation[] = changes.map((change, index) => {
    leaves.push(...change.added);
    return {
      batchNo: index + 1,
      ...change,
      root: groupRoot(leaves),
      size: leaves.length,
      slot: 1_975_000,
    };
  });
  return { operations, loggedThrough };
}

/** `publicThrough`: the changes of closed slots, the only ones served; all of them by default. */
async function serve(
  state: ReturnType<typeof site>,
  overrides: {
    floor?: number;
    root?: string;
    leaves?: string[];
    publicThrough?: number;
    legacy?: boolean;
    /** One log entry per batch, so the log holds every logged root, not only the last. */
    perBatch?: boolean;
    /** How many changes each read of the members serves; `publicThrough` by default. */
    servedThrough?: () => number;
    /** The change number the site serves for its newest root. */
    latestBatch?: number;
  } = {},
) {
  const { operations, loggedThrough } = state;
  const bodies: Record<string, unknown>[] = [
    {
      kind: "ticket-key",
      epochId: "current",
      publicKeyHash: "key",
      issueFrom: "2020-01-01T00:00:00Z",
      issueUntil: "2100-01-01T00:00:00Z",
      protocol: { anonymityFloor: overrides.floor ?? 2 },
    },
  ];
  if (loggedThrough > 0) {
    const slot = operations.slice(0, loggedThrough);
    if (overrides.legacy) {
      for (const operation of slot)
        bodies.push({
          kind: "group-root",
          groupId: "members",
          batchNo: operation.batchNo,
          root: overrides.root ?? operation.root,
          size: operation.size,
        });
    } else if (overrides.perBatch) {
      for (const operation of slot)
        bodies.push({
          kind: "group-roots",
          groupId: "members",
          firstBatch: operation.batchNo,
          lastBatch: operation.batchNo,
          previousRoot: "0",
          operationsHash: toHex(
            await labelledHash(
              LABELS.groupOperations,
              canonicalBytes([{ batchNo: operation.batchNo, added: operation.added }]),
            ),
          ),
          finalRoot: operation.root,
          size: operation.size,
        });
    } else
      bodies.push({
        kind: "group-roots",
        groupId: "members",
        firstBatch: 1,
        lastBatch: loggedThrough,
        previousRoot: "0",
        operationsHash: toHex(
          await labelledHash(
            LABELS.groupOperations,
            canonicalBytes(slot.map(({ batchNo, added }) => ({ batchNo, added }))),
          ),
        ),
        finalRoot: overrides.root ?? slot.at(-1)!.root,
        size: slot.at(-1)!.size,
      });
  }
  const entries: { seq: number; kind: string; petitionId: null; payload: string; entryHash: string }[] = [];
  let previous: Uint8Array = GENESIS_HASH;
  for (const [index, { kind, ...data }] of bodies.entries()) {
    const payload = canonicalize({ kind, petitionId: null, day: "2026-10-26", data });
    const hash = await chainHash(LABELS.transparencyLog, previous, utf8(payload));
    entries.push({ seq: index + 1, kind: String(kind), petitionId: null, payload, entryHash: toHex(hash) });
    previous = hash;
  }
  const leavesAt = (batchNo: number) => operations.slice(0, batchNo).flatMap((operation) => operation.added);

  useTransport({
    async request(path) {
      const url = new URL(path, "https://x");
      const after = Number(url.searchParams.get("after") ?? "0");
      if (url.pathname === "/api/transparency")
        return { pageSize: 1000, entries: entries.filter((e) => e.seq > after), next: null };
      const latest = operations[(overrides.servedThrough?.() ?? overrides.publicThrough ?? operations.length) - 1]!;
      const leaves = overrides.leaves ?? leavesAt(latest.batchNo);
      return {
        latest: { batchNo: overrides.latestBatch ?? latest.batchNo, root: groupRoot(leaves), size: latest.size },
        from: 0,
        commitments: leaves,
        leafCount: leaves.length,
        checkpoint: { batchNo: 0, leafCount: 0 },
        anonymityFloor: 1,
        capacity: 2 ** 20,
      };
    },
  });
}

describe("the browser accepts only roots that extend a logged one", () => {
  beforeEach(() => store.clear());

  it("proves once more, on members read again, when a proof's root is not the published one", async () => {
    const state = site([{ added: [member(1), member(2)] }], 1);
    await serve(state);
    const roots = ["another", undefined, "another", "another"];
    const run = async (group: { root: string }) => ({ merkleTreeRoot: roots.shift() ?? group.root });
    expect(await proveInGroup("members", member(1), run)).toEqual({ merkleTreeRoot: state.operations[0]!.root });
    await expect(proveInGroup("members", member(1), run)).rejects.toMatchObject({ code: "root-unknown" });
    expect(roots).toEqual([]);
  });

  it("counts no logged members from unsupported root announcements", async () => {
    const state = site([{ added: [member(1), member(2)] }], 1);
    await serve(state, { legacy: true });
    expect(await loadGroup("members", member(1))).toEqual({ status: "below-floor", size: 0 });
    store.clear();
    await serve(state, { legacy: true, root: "12345" });
    expect(await loadGroup("members", member(1))).toEqual({ status: "below-floor", size: 0 });
    store.clear();
    await serve(state, { legacy: true, leaves: [member(1), member(3)] });
    expect(await loadGroup("members", member(1))).toEqual({ status: "below-floor", size: 0 });
  });

  it("cannot lower the floor with page or group-response values", async () => {
    const state = site([{ added: [member(1), member(2), member(3)] }], 1);
    await serve(state, { floor: 50 });
    // loadGroup takes no page parameters, and the served group's value is ignored.
    expect(await loadGroup("members", member(1))).toEqual({ status: "below-floor", size: 3 });
  });

  it("refuses a root other than the logged one for a logged batch, or one older than the log", async () => {
    const state = site([{ added: [member(1), member(2), member(3)] }], 1);
    // Members beyond the logged ones, under the logged change number: a root shown to this device alone.
    await serve(state, { leaves: [member(1), member(2), member(3), member(4)] });
    expect(await loadGroup("members", member(4))).toEqual({ status: "unlogged" });
    store.clear();
    await serve(state, { latestBatch: 0 });
    expect(await loadGroup("members", member(3))).toEqual({ status: "unlogged" });
  });

  it("a newcomer proves at once; the floor counts only the logged members", async () => {
    const state = site([{ added: [member(1), member(2), member(3)] }, { added: [member(4)] }], 1);
    await serve(state);
    const ready = await loadGroup("members", member(4));
    expect(ready).toMatchObject({ status: "ready", root: state.operations[1]!.root });
    // Three logged, the newcomer not counted: three. A fresh log with a larger announced floor.
    store.clear();
    await serve(state, { floor: 4 });
    expect(await loadGroup("members", member(4))).toEqual({ status: "below-floor", size: 3 });
  });

  it("a newcomer whose slot is still open proves with its own admission answer, until the slot is public", async () => {
    const state = site(
      [{ added: [member(1), member(2), member(3)] }, { added: [member(5)] }, { added: [member(4)] }],
      1,
    );
    await serve(state, { publicThrough: 1 });
    expect(await loadGroup("members", member(4))).toEqual({ status: "not-member" });
    // The admission answer: what came after the public members, through this identity, and the root.
    const view = {
      groupId: "members",
      from: 3,
      added: [member(5), member(4)],
      batchNo: 3,
      root: state.operations[2]!.root,
    };
    await keepPrivateView({ ...view, root: state.operations[1]!.root });
    expect(await loadGroup("members", member(4))).toEqual({ status: "not-member" });
    await keepPrivateView(view);
    expect(await loadGroup("members", member(4))).toMatchObject({
      status: "ready",
      root: view.root,
      commitments: [member(1), member(2), member(3), member(5), member(4)],
    });
    // Once its slot closes the public members include it, and the kept answer goes.
    await serve(state);
    expect(await loadGroup("members", member(4))).toMatchObject({ status: "ready", root: view.root });
    expect(store.has("group-private:members")).toBe(false);
  });

  it("keeps a private witness usable when publication advances through only part of its suffix", async () => {
    const state = site(
      [{ added: [member(1), member(2), member(3)] }, { added: [member(5)] }, { added: [member(4)] }],
      1,
    );
    await serve(state, { publicThrough: 1 });
    await keepPrivateView({
      groupId: "members",
      from: 3,
      added: [member(5), member(4)],
      batchNo: 3,
      root: state.operations[2]!.root,
    });
    state.loggedThrough = 2;
    await serve(state, { publicThrough: 2 });
    expect(await loadGroup("members", member(4))).toMatchObject({ status: "ready", root: state.operations[2]!.root });
    expect(store.has("group-private:members")).toBe(true);
  });

  it("expires private witnesses without renewing the same witness on retry", async () => {
    const state = site([{ added: [member(1), member(2), member(3)] }, { added: [member(4)] }], 1);
    await serve(state, { publicThrough: 1 });
    const view = { groupId: "members", from: 3, added: [member(4)], batchNo: 2, root: state.operations[1]!.root };
    await keepPrivateView(view);
    const expiresAt = (store.get("group-private:members") as { expiresAt: number }).expiresAt;
    await keepPrivateView(view);
    expect((store.get("group-private:members") as { expiresAt: number }).expiresAt).toBe(expiresAt);
    (store.get("group-private:members") as { expiresAt: number }).expiresAt = Date.now() - 1;
    expect(await loadGroup("members", member(4))).toEqual({ status: "not-member" });
  });

  it("reads the members once more when a root was logged meanwhile, and refuses members older than the log", async () => {
    const state = site(
      [{ added: [member(1), member(2)] }, { added: [member(3), member(4)] }, { added: [member(5)] }],
      2,
    );
    let reads = 0;
    await serve(state, { perBatch: true, servedThrough: () => (++reads === 1 ? 1 : 3) });
    expect(await loadGroup("members", member(1))).toMatchObject({ status: "ready" });
    expect(reads).toBe(2);
    store.clear();
    await serve(state, { perBatch: true, servedThrough: () => 1 });
    expect((await loadGroup("members", member(1))).status).toBe("unlogged");
  });

  it("keeps every root it remembers until it is checked, however many there are", async () => {
    const others = Array.from({ length: 50 }, (_, index) => ({
      groupId: "other",
      batchNo: index + 1,
      root: "root",
      leafCount: 1,
    }));
    store.set("unlogged-roots-2", others);
    const state = site([{ added: [member(1), member(2), member(3)] }, { added: [member(4)] }], 1);
    await serve(state);
    expect(await loadGroup("members", member(4))).toMatchObject({ status: "ready" });
    const remembered = store.get("unlogged-roots-2") as unknown[];
    expect(remembered).toHaveLength(51);
    expect(remembered[0]).toEqual(others[0]);
  });

  it("refuses members that do not extend the logged root, or a logged root missing from the log", async () => {
    const state = site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 1);
    await serve(state, { leaves: [member(1), member(5), member(3)] });
    expect(await loadGroup("members", member(3))).toEqual({ status: "unlogged" });
    store.clear();
    await serve(state, { root: groupRoot([member(1), member(5)]) });
    expect(await loadGroup("members", member(3))).toEqual({ status: "unlogged" });
  });

  it("checks every answer, not a cached verdict: a logged member swapped after a good answer is caught (1.3)", async () => {
    const state = site([{ added: [member(1), member(2), member(3)] }], 1);
    await serve(state);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    // The same logged batch, root and count, with one logged member replaced.
    await serve(state, { leaves: [member(1), member(5), member(3)] });
    expect(await loadGroup("members", member(3))).toEqual({ status: "unlogged" });
    await serve(state);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
  });

  it("refuses a second root for a batch it was shown before logging: a contradiction, and the first stays", async () => {
    const shown = site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 1);
    await serve(shown);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    const remembered = [{ groupId: "members", batchNo: 2, root: shown.operations[1]!.root, leafCount: 3 }];
    // The same change number 2, still not logged, now with another member: one of the two is not the group's.
    await serve(site([{ added: [member(1), member(2)] }, { added: [member(3), member(6)] }], 1));
    expect(await loadGroup("members", member(3))).toEqual({ status: "unlogged" });
    expect(store.get("unlogged-roots-2")).toEqual(remembered);
    // Shown the first one again, it is the one remembered.
    await serve(shown);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    expect(store.get("unlogged-roots-2")).toEqual(remembered);
  });

  it("checks later that a root it proved against before logging is what the logged members give (1.4)", async () => {
    const early = site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 1);
    await serve(early);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    const remembered = [{ groupId: "members", batchNo: 2, root: early.operations[1]!.root, leafCount: 3 }];
    expect(store.get("unlogged-roots-2")).toEqual(remembered);

    // The logged change number 2 turned out different: this device was shown a root nobody else saw.
    // (A fresh log index, so only the remembered root can fail.) The evidence stays.
    store.delete(logIndex.prefix);
    const split = site([{ added: [member(1), member(2)] }, { added: [member(6)] }], 2);
    await serve(split);
    expect(await loadGroup("members", member(1))).toEqual({ status: "unlogged" });
    expect(store.get("unlogged-roots-2")).toEqual(remembered);

    // The honest site, now logged: the remembered root holds and is let go.
    store.delete(logIndex.prefix);
    const honest = site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 2);
    await serve(honest);
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    expect(store.get("unlogged-roots-2")).toEqual([]);
  });
});

describe("the roots remembered before logging are evidence, written by one tab at a time", () => {
  /** The device's Web Locks, held one at a time per name; which are held when the remembered roots are written. */
  const held = new Set<string>();
  const writes: boolean[] = [];
  const set = store.set.bind(store);
  beforeEach(() => {
    store.clear();
    writes.length = 0;
    vi.stubGlobal("navigator", {
      locks: {
        async request<T>(name: string, work: () => Promise<T>): Promise<T> {
          held.add(name);
          try {
            return await work();
          } finally {
            held.delete(name);
          }
        },
      },
    });
    store.set = (key, value) => {
      if (key === "unlogged-roots-2") writes.push(held.has("petitions-device:unlogged-roots-2"));
      return set(key, value);
    };
  });
  afterEach(() => {
    store.set = set;
    vi.unstubAllGlobals();
  });

  it("remembers a root, and lets it go once logged, only inside the device-wide lock, so no tab drops another's", async () => {
    await serve(site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 1));
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    store.delete(logIndex.prefix);
    await serve(site([{ added: [member(1), member(2)] }, { added: [member(3)] }], 2));
    expect((await loadGroup("members", member(3))).status).toBe("ready");
    expect(store.get("unlogged-roots-2")).toEqual([]);
    expect(writes).toEqual([true, true]);
  });
});
