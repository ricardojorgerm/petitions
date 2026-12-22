// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Site-wide Semaphore groups (docs/protocol.md#3-public-clock-group-replay-and-renewal). A commitment joins the
 * `members` group at admission, never because of a petition action. Each change is applied at once as its own numbered
 * root and carries only its slot of the public clock; each closed slot's changes are logged together, so anyone can
 * replay them, and public reads serve closed slots only.
 */
import { canonicalBytes, labelledHash, LABELS, toHex } from "@petitions/crypto";
import { EMPTY_GROUP_ROOT, MEMBERS_GROUP } from "../../constants.ts";
import { minutesFrom, slotEnd, slotStart } from "../../dates.ts";
import { siteDay, type CoreContext } from "../../context.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import type { GroupOperation, GroupRootRow } from "../../rows.ts";
import type { TransparencyPayloads } from "../../transparency.ts";
import { appendClosedSlots, intakeSlot, queueTransparencyEntry } from "../site/logs.ts";
import { currentPublicEpoch } from "./epoch-keys.ts";
import { mainLeaves, nextGroupRoot, rootSlot, writeGroupRoot } from "./group-tree.ts";

/** A family's generations are "members", "members.2", "members.3", and so on. */
export function generationId(family: string, generation: number): string {
  return generation === 1 ? family : `${family}.${generation}`;
}

/** Storage or a transaction: what reading a family's generations needs. */
type GenerationReader = { storage: Pick<StorageOperations, "listGroupGenerations"> };

/**
 * The open generations of a family, newest first: admissions prefer a logged eligible group; proofs against
 * any of them are accepted. A group that is not a family (an attested group) is its own only generation.
 */
export async function openGroups(context: GenerationReader, family: string): Promise<string[]> {
  const generations = await context.storage.listGroupGenerations(family);
  if (generations.length === 0) return [family];
  return generations.filter((generation) => !generation.closedAt).map((generation) => generation.groupId);
}

/**
 * Applies a group's pending changes at once, as one new numbered root: a newcomer can prove right away. The root is served now and logged with its slot later.
 */
export async function applyGroupChanges(
  context: Pick<CoreContext, "storage" | "clock" | "settings">,
  groupId: string = MEMBERS_GROUP,
): Promise<GroupRootRow | undefined> {
  return context.storage.transaction(async (transaction) => {
    // Exclusive, as publication takes it: an admission or a signature still in flight finishes first, so none
    // lands in a batch or a slot this change has already moved past.
    await transaction.lockAnonymousIntake();
    await transaction.lockGroup(groupId);
    const latest = await transaction.latestGroupRoot(groupId);
    const batchNo = (latest?.batchNo ?? 0) + 1;
    if (!(await transaction.assignPendingToBatch(groupId, batchNo))) return undefined;
    const added = await mainLeaves(transaction, groupId, batchNo - 1, batchNo);
    const { root: next, size } = await nextGroupRoot(transaction, groupId, latest, [], added);
    const slot = rootSlot(latest, await intakeSlot(context, transaction));
    const root: GroupRootRow = { groupId, batchNo, root: next, size, ...slot };
    await writeGroupRoot(transaction, root);
    return root;
  });
}

/** The newest root of a closed slot: what public reads serve. */
export function latestPublicRoot(
  context: Pick<CoreContext, "storage" | "clock">,
  groupId: string,
): Promise<GroupRootRow | undefined> {
  return context.storage.latestGroupRoot(groupId, context.clock.now());
}

/** What a newcomer (or a moved member) needs to prove before their slot closes: see `privateGroupView`. */
export type GroupView = { groupId: string; from: number; added: string[]; batchNo: number; root: string };

/**
 * What a newcomer main already holds needs to prove before their slot closes, for the admission answer only,
 * as their reservation gave it: the commitments added after the logged view, through their own, and the root
 * they give. Undefined when their change is already public (or not in the group).
 */
export async function privateGroupView(
  context: Pick<CoreContext, "clock"> & { storage: StorageOperations },
  commitment: string,
  groupId: string = MEMBERS_GROUP,
): Promise<GroupView | undefined> {
  const { storage } = context;
  const batchNo = await storage.findCommitmentBatch(groupId, commitment);
  if (batchNo === undefined) return undefined;
  const root = await storage.getGroupRoot(groupId, batchNo);
  if (!root || slotEnd(root) <= context.clock.now()) return undefined;
  const logged = await storage.lastLoggedGroupRoot(groupId);
  return {
    groupId,
    from: logged?.size ?? 0,
    added: await mainLeaves(storage, groupId, logged?.batchNo ?? 0, batchNo),
    batchNo,
    root: root.root,
  };
}

/** The hash of a slot's ordered changes, as logged and replayed. */
export async function groupOperationsHash(operations: readonly GroupOperation[]): Promise<string> {
  return toHex(
    await labelledHash(
      LABELS.groupOperations,
      canonicalBytes(operations.map(({ batchNo, added }) => ({ batchNo, added }))),
    ),
  );
}

/** Roots in batch order, cut into one run per slot: a later batch is never in an earlier slot. */
export function slotRuns<T extends Pick<GroupRootRow, "slotNo" | "slotMinutes">>(roots: readonly T[]): T[][] {
  const runs: T[][] = [];
  for (const root of roots) {
    const run = runs.at(-1);
    if (run && run[0]!.slotNo === root.slotNo && run[0]!.slotMinutes === root.slotMinutes) run.push(root);
    else runs.push([root]);
  }
  return runs;
}

/**
 * One slot's `group-roots` entry: the numbers its run of roots covers, the root it starts from, the hash of its
 * changes and the root it ends at.
 */
export async function groupRootsEntry(
  groupId: string,
  previousRoot: string,
  run: readonly GroupRootRow[],
  operations: readonly GroupOperation[],
): Promise<TransparencyPayloads["group-roots"]> {
  const first = run[0]!;
  const last = run.at(-1)!;
  return {
    groupId,
    slot: first.slotNo,
    slotMinutes: first.slotMinutes,
    firstBatch: first.batchNo,
    lastBatch: last.batchNo,
    previousRoot,
    operationsHash: await groupOperationsHash(operations),
    finalRoot: last.root,
    size: last.size,
  };
}

/**
 * Writes every closed slot's changes as one `group-roots` entry each, in order (catching up after a missed
 * run). Each entry belongs to the slot it covers, so the flush in the same transaction appends it with that
 * slot's other entries, and a root is never marked logged before its entry exists. A slot without
 * changes writes nothing.
 */
async function queueClosedGroupRootSlots(
  context: Pick<CoreContext, "clock" | "settings">,
  transaction: StorageOperations,
  groupId: string,
): Promise<void> {
  const now = context.clock.now();
  await transaction.lockGroup(groupId);
  let previous = await transaction.lastLoggedGroupRoot(groupId);
  for (const run of slotRuns(await transaction.listUnloggedGroupRoots(groupId))) {
    const first = run[0]!;
    if (slotEnd(first) > now) return;
    const last = run.at(-1)!;
    const operations = await transaction.listGroupOperations(groupId, first.batchNo - 1, last.batchNo, run.length);
    await queueTransparencyEntry(
      context,
      transaction,
      "group-roots",
      null,
      await groupRootsEntry(groupId, previous?.root ?? EMPTY_GROUP_ROOT, run, operations),
      {
        day: siteDay(context, slotStart(first.slotNo, first.slotMinutes)),
        slotNo: first.slotNo,
        slotMinutes: first.slotMinutes,
      },
    );
    await transaction.markGroupRootsLogged(groupId, last.batchNo);
    previous = last;
  }
}

/**
 * At each boundary of the public clock: the closed slots' group entries and every queued entry
 * of the closed slots go into the logs together, hash-sorted within each slot. Returns the entries added.
 */
export async function flushLogs(
  context: Pick<CoreContext, "storage" | "clock" | "settings">,
  groupIds?: readonly string[],
): Promise<number> {
  const groups = groupIds ?? (await openGroups(context, MEMBERS_GROUP));
  return context.storage.transaction(async (transaction) => {
    // Exclusive, as publication takes it: what was accepted in a slot is queued before that slot is appended.
    await transaction.lockAnonymousIntake();
    for (const groupId of groups) await queueClosedGroupRootSlots(context, transaction, groupId);
    return appendClosedSlots(context, transaction);
  });
}

/** Scheduler job: applies any pending change at once, then appends the closed slots to the logs. */
export async function runGroupBatch(context: CoreContext): Promise<GroupRootRow[]> {
  const groupIds = await openGroups(context, MEMBERS_GROUP);
  const published: GroupRootRow[] = [];
  for (const groupId of groupIds) {
    const row = await applyGroupChanges(context, groupId);
    if (row) published.push(row);
  }
  await flushLogs(context, groupIds);
  return published;
}

export type RootError = "root-unknown" | "root-expired" | "root-below-floor";

/**
 * The members that count toward the anonymity floor at a root, as the browser counts them:
 * only logged members present at it. Leaves are never removed, so that is the root's own size once it is
 * logged, and the last logged root's size before then.
 */
export function loggedMembersAt(row: GroupRootRow, lastLogged: GroupRootRow | undefined): number {
  return lastLogged ? Math.min(row.size, lastLogged.size) : 0;
}

/** The logged members at `row`: a logged root's are all its own, so no other root is read to count them. */
async function loggedMembers(context: Pick<CoreContext, "storage">, row: GroupRootRow): Promise<number> {
  if (row.logged) return row.size;
  return loggedMembersAt(row, await context.storage.lastLoggedGroupRoot(row.groupId));
}

/**
 * A proof's root must be a stored root or a reservation the intake holds, of an open generation,
 * replaced no longer ago than the root history window (the latest root never ages), and at or above the anonymity floor.
 * A closed generation's roots are unknown.
 */
export async function checkRoot(
  context: Pick<CoreContext, "storage" | "clock" | "config" | "settings" | "intake" | "publicEpochs">,
  eligibleGroup: string,
  root: string,
): Promise<Result<GroupRootRow, RootError>> {
  for (const groupId of await openGroups(context, eligibleGroup)) {
    let row = await context.storage.findGroupRoot(groupId, root);
    if (!row) {
      row = (await context.intake.pendingGroup(groupId, context.storage)).find(
        (change) => change.groupRoot.root === root,
      )?.groupRoot;
      // Publication can commit and remove the reservation between these reads.
      row ??= await context.storage.findGroupRoot(groupId, root);
    }
    if (!row) continue;
    // Each depends on the root alone.
    const [members, epoch, replacedBy] = await Promise.all([
      loggedMembers(context, row),
      currentPublicEpoch(context),
      context.storage.getGroupRoot(groupId, row.batchNo + 1),
    ]);
    // A raised floor applies from its epoch's first moment, before the settings in force take it at the next tick.
    const epochFloor = epoch?.protocol.anonymityFloor ?? 0;
    if (members < Math.max(epochFloor, context.settings().anonymityFloor)) return err("root-below-floor");
    const replaced = replacedBy && slotStart(replacedBy.slotNo, replacedBy.slotMinutes);
    if (replaced && minutesFrom(replaced, context.config.windows.rootHistoryHours * 60) < context.clock.now())
      return err("root-expired");
    return ok(row);
  }
  return err("root-unknown");
}
