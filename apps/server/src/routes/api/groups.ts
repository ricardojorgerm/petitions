// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The group as anyone may read it: its members at the newest root of a closed slot, and its numbered changes,
 * so a browser can prove against a root and anyone can replay the logged ones. Both read the public context.
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { groupSnapshot, latestPublicRoot, usableCheckpoint, type CoreContext, type GroupLeaf } from "@petitions/core";
import { GROUP_OPERATIONS_PAGE } from "@petitions/core/constants";
import { publicReadContext, type ServerDependencies } from "../../dependencies.ts";
import { errorResponse, pageParam, type AppEnvironment } from "../../http.ts";
import { alreadyHeld, setCachePolicy } from "../../public-response.ts";

export function groupRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { config } = dependencies;

  const groupLeavesAtBatch = groupLeafReader(publicReadContext(dependencies));

  /**
   * The group's members at the newest root of a closed slot. `?since=<checkpoint batch>` returns
   * only what changed after a checkpoint the browser has cached: the leaves from `from` on.
   */
  app.get("/groups/:groupId", async (c) => {
    const context = publicReadContext(dependencies);
    // One snapshot for the whole answer: its floor and slot length are those of the cutoff this read sees.
    const settings = context.settings();
    const groupId = c.req.param("groupId");
    const latest = await latestPublicRoot(context, groupId);
    const sinceText = c.req.query("since");
    const since = usableCheckpoint(
      latest?.batchNo,
      sinceText !== undefined && /^\d{1,9}$/.test(sinceText) ? Number(sinceText) : undefined,
    );
    // Everything below follows from these: a requester that has this answer is not sent the members again.
    const validator = createHash("sha256")
      .update(JSON.stringify([latest, since ?? 0, settings.anonymityFloor, settings.slotMinutes]))
      .digest("base64url")
      .slice(0, 22);
    if (alreadyHeld(c, validator)) return c.body(null, 304);
    const leaves = latest ? await groupLeavesAtBatch(groupId, latest.batchNo) : [];
    const { from, checkpoint } = groupSnapshot(leaves, latest?.batchNo, since);
    return c.json({
      groupId,
      latest: latest
        ? {
            batchNo: latest.batchNo,
            root: latest.root,
            size: latest.size,
            slot: latest.slotNo,
            slotMinutes: latest.slotMinutes,
          }
        : null,
      from,
      commitments: leaves.slice(from).map((leaf) => leaf.commitment),
      leafCount: leaves.length,
      checkpoint,
      capacity: 2 ** config.treeDepth,
      anonymityFloor: settings.anonymityFloor,
      treeDepth: config.treeDepth,
      slotMinutes: settings.slotMinutes,
    });
  });

  /**
   * Every numbered change of the closed slots, in order, so anyone can replay the logged roots: fixed pages
   * of `GROUP_OPERATIONS_PAGE` numbers. Each carries its slot number, never a finer time.
   */
  app.get("/groups/:groupId/operations", async (c) => {
    const context = publicReadContext(dependencies);
    const page = pageParam(c);
    if (page === undefined) return errorResponse(c, "request-invalid");
    const groupId = c.req.param("groupId");
    const after = page * GROUP_OPERATIONS_PAGE;
    const through = Math.min(after + GROUP_OPERATIONS_PAGE, (await latestPublicRoot(context, groupId))?.batchNo ?? 0);
    const operations =
      through > after ? await context.storage.listGroupOperations(groupId, after, through, GROUP_OPERATIONS_PAGE) : [];
    const full = operations.length === GROUP_OPERATIONS_PAGE;
    if (full) setCachePolicy(c, "immutable", dependencies);
    return c.json({
      page,
      entries: operations.map(({ slotNo, ...operation }) => ({ ...operation, slot: slotNo })),
      next: full ? page + 1 : null,
    });
  });

  return app;
}

/** The memory the cached trees may take in all, about 450,000 leaves; each leaf's object costs some more. */
const LEAF_CACHE_BYTES = 64 * 1024 * 1024;
const LEAF_OVERHEAD_BYTES = 64;

/**
 * The group's leaves at one root: they change only when a root is published, so they are read once per root,
 * not per request.
 */
export function groupLeafReader(
  publicContext: CoreContext,
): (groupId: string, batchNo: number) => Promise<GroupLeaf[]> {
  const leafCache = new Map<string, { batchNo: number; leaves: GroupLeaf[]; bytes: number }>();
  /** The read in flight for each group and root: the requests that arrive during it share it. */
  const leafReads = new Map<string, Promise<GroupLeaf[]>>();
  const groupLeavesAtBatch = async (groupId: string, batchNo: number): Promise<GroupLeaf[]> => {
    const cached = leafCache.get(groupId);
    if (cached?.batchNo === batchNo) return cached.leaves;
    const key = `${groupId}@${batchNo}`;
    const reading = leafReads.get(key);
    if (reading) return reading;
    const read = (async () => {
      // Exactly the tree at `batchNo`: a batch committed after it was read adds nothing here.
      const leaves = await publicContext.storage.listGroupLeaves(groupId, batchNo);
      // A read that finishes after one for a newer root must not put the older tree back.
      if ((leafCache.get(groupId)?.batchNo ?? -1) > batchNo) return leaves;
      // Cache only a bounded number of real generations, in a bounded memory.
      leafCache.delete(groupId);
      const bytes = leaves.reduce((total, leaf) => total + leaf.commitment.length + LEAF_OVERHEAD_BYTES, 0);
      if (bytes <= LEAF_CACHE_BYTES) leafCache.set(groupId, { batchNo, leaves, bytes });
      while (leafCache.size > 4 || [...leafCache.values()].reduce((n, entry) => n + entry.bytes, 0) > LEAF_CACHE_BYTES)
        leafCache.delete(leafCache.keys().next().value!);
      return leaves;
    })().finally(() => leafReads.delete(key));
    leafReads.set(key, read);
    return read;
  };
  return groupLeavesAtBatch;
}
