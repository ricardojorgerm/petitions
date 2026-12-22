// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  groupRoot,
  identityCommitment,
  signMigration,
  verifyMigration,
  type MigrationSignature,
} from "@petitions/crypto/semaphore-identity";

const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));
vi.mock("../src/lib/membership/prover.ts", () => ({
  rootOf: async (commitments: string[]) => groupRoot(commitments),
  commitmentFor: async (secret: Uint8Array) => identityCommitment(secret),
  signMigrationFor: (secret: Uint8Array, groupId: string) => signMigration(secret, groupId),
}));

const { useTransport } = await import("../src/lib/site/api.ts");
const { inGroup, loadGroup } = await import("../src/lib/membership/groups.ts");
const { migrateIfDue } = await import("../src/lib/membership/renewal.ts");

const secret = (n: number) => new Uint8Array(32).fill(n);
const member = (n: number) => identityCommitment(secret(n));
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** Each generation's members, all logged; the log has their slot entries and the renewal entries given. */
async function serve(
  groups: Record<string, string[]>,
  renewals: { opened: string; closed?: boolean }[],
  posted: { path: string; body: unknown }[] = [],
) {
  const bodies: Record<string, unknown>[] = [
    {
      kind: "ticket-key",
      epochId: "current",
      publicKeyHash: "key",
      issueFrom: "2020-01-01T00:00:00Z",
      issueUntil: "2100-01-01T00:00:00Z",
      protocol: { anonymityFloor: 3 },
    },
  ];
  for (const [groupId, leaves] of Object.entries(groups)) {
    if (leaves.length === 0) continue;
    bodies.push({
      kind: "group-roots",
      groupId,
      firstBatch: 1,
      lastBatch: 1,
      previousRoot: "0",
      operationsHash: toHex(
        await labelledHash(LABELS.groupOperations, canonicalBytes([{ batchNo: 1, added: leaves }])),
      ),
      finalRoot: groupRoot(leaves),
      size: leaves.length,
    });
  }
  let previousGroup = "members";
  for (const renewal of renewals) {
    bodies.push({ kind: "group-renewal", family: "members", closing: previousGroup, opened: renewal.opened });
    if (renewal.closed) bodies.push({ kind: "group-closed", family: "members", groupId: previousGroup });
    previousGroup = renewal.opened;
  }
  const entries: { seq: number; kind: string; petitionId: null; payload: string; entryHash: string }[] = [];
  let previous: Uint8Array = GENESIS_HASH;
  for (const [index, { kind, ...data }] of bodies.entries()) {
    const payload = canonicalize({ kind, petitionId: null, day: "2026-10-26", data });
    const hash = await chainHash(LABELS.transparencyLog, previous, utf8(payload));
    entries.push({ seq: index + 1, kind: String(kind), petitionId: null, payload, entryHash: toHex(hash) });
    previous = hash;
  }
  store.clear();
  useTransport({
    async request(path, init) {
      const url = new URL(path, "https://x");
      if (url.pathname === "/api/transparency") return { pageSize: 1000, entries, next: null };
      if (init.method === "POST") {
        posted.push({ path: url.pathname, body: init.body });
        const { groupId, commitment } = init.body as { groupId: string; commitment: string };
        const leaves = groups[groupId]!;
        return {
          ok: true,
          group: {
            groupId,
            from: leaves.length,
            added: [commitment],
            batchNo: 2,
            root: groupRoot([...leaves, commitment]),
          },
        };
      }
      const groupId = decodeURIComponent(url.pathname.split("/")[3]!);
      const leaves = groups[groupId] ?? [];
      return {
        latest: leaves.length ? { batchNo: 1, root: groupRoot(leaves), size: leaves.length } : null,
        from: 0,
        commitments: leaves,
        leafCount: leaves.length,
        checkpoint: { batchNo: 0, leafCount: 0 },
        capacity: 2 ** 20,
        logged: leaves.length ? { batchNo: 1, root: groupRoot(leaves), leafCount: leaves.length } : null,
      };
    },
  });
}

describe("the browser and group generations", () => {
  const old = [member(1), member(2), member(3), member(4)];
  beforeEach(() => store.clear());

  it("uses only generations the log names: a group the site serves alone is never asked for", async () => {
    await serve({ members: old, "members.2": [member(1), member(2), member(3)] }, []);
    expect(await loadGroup("members", member(1))).toMatchObject({ status: "ready", groupId: "members" });
  });

  it("proves in the newest generation once it reaches the floor, in the older one until then", async () => {
    await serve({ members: old, "members.2": [member(1), member(2)] }, [{ opened: "members.2" }]);
    expect(await loadGroup("members", member(1))).toMatchObject({ status: "ready", groupId: "members" });
    await serve({ members: old, "members.2": [member(1), member(2), member(3)] }, [{ opened: "members.2" }]);
    expect(await loadGroup("members", member(1))).toMatchObject({ status: "ready", groupId: "members.2" });
    // Not moved yet: the old generation, while it is open.
    expect(await loadGroup("members", member(4))).toMatchObject({ status: "ready", groupId: "members" });
  });

  it("a closed generation is not used: a member who never moved has no entry", async () => {
    await serve({ members: old, "members.2": [member(1), member(2), member(3)] }, [
      { opened: "members.2", closed: true },
    ]);
    expect(await loadGroup("members", member(4))).toEqual({ status: "not-member" });
    expect(await inGroup("members", member(4))).toBe(false);
    expect(await inGroup("members", member(1))).toBe(true);
  });

  it("moves an identity of the older generation by itself, signed with the identity, once", async () => {
    const posted: { path: string; body: unknown }[] = [];
    await serve({ members: old, "members.2": [member(1)] }, [{ opened: "members.2" }], posted);
    expect(await migrateIfDue(base64(secret(4)))).toBe("moved");
    expect(posted).toHaveLength(1);
    const body = posted[0]!.body as { groupId: string; commitment: string; migration: MigrationSignature };
    expect(posted[0]!.path).toBe("/api/migrations");
    expect(body.groupId).toBe("members.2");
    expect(body.commitment).toBe(member(4));
    expect(await verifyMigration(member(4), "members.2", body.migration)).toBe(true);
    // The kept answer puts it in the new generation: nothing more to send.
    expect(await inGroup("members", member(4))).toBe(true);
    expect(await migrateIfDue(base64(secret(4)))).toBe("not-needed");
    // Already moved, not a member at all, or no renewal under way: nothing is sent.
    expect(await migrateIfDue(base64(secret(1)))).toBe("not-needed");
    expect(await migrateIfDue(base64(secret(9)))).toBe("not-needed");
    await serve({ members: old }, [], posted);
    expect(await migrateIfDue(base64(secret(2)))).toBe("not-needed");
    expect(posted).toHaveLength(1);
  });
});
