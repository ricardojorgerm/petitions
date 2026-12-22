// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Private, durable membership witnesses. Call while holding the shared anonymous-intake lock (publication
 * cannot move reservations to main meanwhile) and the family's membership-intake lock (leaf order).
 * Also how a reserved change enters main, the same for publication and for the direct intake.
 */
import { slotNumber } from "../../dates.ts";
import type { AnonymousIntake } from "../../intake.ts";
import type { StorageOperations } from "../../ports.ts";
import type { GroupChangeRequest, GroupIntakeOperation, GroupRootRow } from "../../rows.ts";
import type { GroupView } from "./groups.ts";
import { mainLeaves, nextGroupRoot, type ReservedLeaf, rootSlot, writeGroupRoot } from "./group-tree.ts";

/**
 * Adds `operation`'s commitment to the intake as the next numbered root of its group. The outcome is the intake's
 * (`"duplicate"` when the commitment is already reserved or in main, `"spent"` when its token was), with the
 * newcomer's private view when there is one. Throws when the reserved chain does not continue from main's latest root.
 */
export async function queuePrivateGroupChange(
  storage: StorageOperations,
  intake: AnonymousIntake,
  operation: GroupChangeRequest,
) {
  const { groupId, commitment } = operation;
  const latest = await storage.latestGroupRoot(groupId);
  const logged = await storage.lastLoggedGroupRoot(groupId);
  // A reservation publication has already moved into main is main's. One read for all of them.
  const held = await intake.pendingGroup(groupId, storage);
  const applied = await storage.commitmentBatches(
    groupId,
    held.map((change) => change.commitment),
  );
  const pending: GroupIntakeOperation[] = held
    .filter((change) => typeof applied.get(change.commitment) !== "number")
    .sort((a, b) => a.groupRoot.batchNo - b.groupRoot.batchNo);
  const reserved: ReservedLeaf[] = [];
  let batchNo = latest?.batchNo ?? 0;
  let size = latest?.size ?? 0;
  for (const { commitment, groupRoot } of pending) {
    if (groupRoot.batchNo !== ++batchNo || groupRoot.size !== ++size)
      throw new Error("pending membership chain mismatch");
    reserved.push({ commitment, groupRoot });
  }
  const index = reserved.findIndex((change) => change.commitment === commitment);
  if (index >= 0) {
    await nextGroupRoot(storage, groupId, latest, reserved);
    const view = await witness(storage, reserved[index]!.groupRoot, latest, logged, reserved.slice(0, index + 1));
    return { outcome: "duplicate" as const, view };
  }
  if ((await storage.findCommitmentBatch(groupId, commitment)) !== undefined)
    return { outcome: "duplicate" as const, view: undefined };
  const previous = reserved.at(-1)?.groupRoot ?? latest;
  const next = await nextGroupRoot(storage, groupId, latest, reserved, [commitment]);
  const cutoff = await storage.publicationCutoff();
  const slot = rootSlot(previous, {
    slotNo: Math.max(operation.slotNo, slotNumber(cutoff, operation.slotMinutes)),
    slotMinutes: operation.slotMinutes,
  });
  const root: GroupRootRow = { groupId, batchNo: batchNo + 1, root: next.root, size: next.size, ...slot };
  const outcome = await intake.accept(
    {
      ...operation,
      slotNo: root.slotNo,
      slotMinutes: root.slotMinutes,
      groupRoot: root,
    },
    storage,
  );
  if (outcome === "spent") return { outcome, view: undefined };
  return {
    outcome,
    view: await witness(storage, root, latest, logged, [...reserved, { commitment, groupRoot: root }]),
  };
}

/**
 * Commits a reserved change into main as the exact next root it reserved: the admission's token spent, the
 * leaf added and numbered, the leaves checked against the root. False, with nothing written, when the
 * admission's token was spent before; any other mismatch is a protocol fault and throws.
 */
export async function applyReservedGroupChange(
  storage: StorageOperations,
  operation: GroupIntakeOperation,
): Promise<boolean> {
  const root = operation.groupRoot;
  const latest = await storage.latestGroupRoot(operation.groupId);
  if ((latest?.batchNo ?? 0) + 1 !== root.batchNo) throw new Error("reserved membership batch mismatch");
  if (operation.kind === "admission" && !(await storage.spendAdmission(operation.tokenHash, operation.epochId)))
    return false;
  if (!(await storage.insertCommitment({ groupId: operation.groupId, commitment: operation.commitment })))
    throw new Error("reserved membership already present");
  await storage.assignPendingToBatch(operation.groupId, root.batchNo);
  // The new batch must be this one leaf: any other would give another root. The leaves before it gave the
  // latest root.
  const added = await mainLeaves(storage, operation.groupId, root.batchNo - 1, root.batchNo);
  if (added.length !== 1 || added[0] !== operation.commitment) throw new Error("reserved membership root mismatch");
  await nextGroupRoot(storage, operation.groupId, latest, [{ commitment: operation.commitment, groupRoot: root }]);
  await writeGroupRoot(storage, root);
  return true;
}

/** The leaves after the logged view through `root` (main's through `latest`, then `reserved`) and the root. */
async function witness(
  storage: StorageOperations,
  root: GroupRootRow,
  latest: GroupRootRow | undefined,
  logged: GroupRootRow | undefined,
  reserved: readonly ReservedLeaf[],
): Promise<GroupView> {
  const from = logged?.size ?? 0;
  const main = await mainLeaves(storage, root.groupId, logged?.batchNo ?? 0, latest?.batchNo ?? 0);
  const added = [...main, ...reserved.map((change) => change.commitment)];
  return { groupId: root.groupId, from, added, batchNo: root.batchNo, root: root.root };
}
