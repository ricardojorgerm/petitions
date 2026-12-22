// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Group renewal. No entry expires by itself: when the capacity line warns, the administrator starts a renewal and the
 * next generation opens beside the current one. Proofs against either are accepted for the overlap, which ends on a
 * date (default a year) or once the new generation's logged members reach a size the administrator set; then the older
 * one closes whole. A device moves its identity into the new generation by itself, in the background, on its first
 * unlock after the start (never in a visit that signs); the day's admission places count these moves too. An identity
 * whose devices never unlock in the overlap needs one email confirmation after it, as a newcomer does.
 */
import { canonicalBytes } from "@petitions/crypto/primitives";
import { queuePrivateGroupChange } from "./pending-group.ts";
import { isIdentityCommitment, verifyMigration, type MigrationSignature } from "@petitions/crypto/semaphore-identity";
import { EMPTY_GROUP_ROOT, MEMBERS_GROUP, RENEWAL_OVERLAP_DAYS } from "../../constants.ts";
import { addDays, compareDays, dayStart, type Day, toDayString } from "../../dates.ts";
import { today, type CoreContext } from "../../context.ts";
import { migrationOperationId } from "../../operation-ids.ts";
import { err, ok, type Result } from "../../result.ts";
import type { StorageOperations } from "../../ports.ts";
import type { GroupGeneration } from "../../rows.ts";
import { generationId, openGroups } from "./groups.ts";
import { queueTransparencyEntry, intakeSlot } from "../site/logs.ts";
import { currentLimits } from "../site/limits.ts";
import type { ChallengeClaim } from "../administration/signed-action.ts";

export interface RenewalRequest {
  overlapDays: number;
  /** Close the older generation once the new one has this many logged members (null: the date only). */
  closeAtSize: number | null;
  credentialId: string;
  evidence: string;
  /** Uses the administrator's challenge up in this renewal's transaction (`signedAdminAction`). */
  claim: ChallengeClaim;
}

/** Whether the overlap and size are within their bounds (the size at least the floor, at most the tree). */
export function validRenewal(
  context: Pick<CoreContext, "config" | "settings">,
  request: Pick<RenewalRequest, "overlapDays" | "closeAtSize">,
): boolean {
  const { overlapDays, closeAtSize } = request;
  if (
    !Number.isInteger(overlapDays) ||
    overlapDays < RENEWAL_OVERLAP_DAYS.min ||
    overlapDays > RENEWAL_OVERLAP_DAYS.max
  )
    return false;
  return (
    closeAtSize === null ||
    (Number.isInteger(closeAtSize) &&
      closeAtSize >= context.settings().anonymityFloor &&
      closeAtSize <= 2 ** context.config.treeDepth)
  );
}

/**
 * Opens the next generation and starts the current one's overlap, with its public `group-renewal` entry.
 * One renewal at a time: refused while an older generation is still open.
 */
export async function startRenewal(
  context: CoreContext,
  request: RenewalRequest,
): Promise<
  Result<{ groupId: string; closesBy: string }, "request-invalid" | "renewal-in-progress" | "challenge-invalid">
> {
  if (!validRenewal(context, request)) return err("request-invalid");
  const family = MEMBERS_GROUP;
  // The overlap ends at the start of a day, so its entry says nothing finer than the day.
  const closesBy = addDays(today(context), request.overlapDays);
  return context.storage.transaction(async (transaction) => {
    // Shared, against publication: the entry queued below is in the queue before its slot is appended.
    await transaction.lockAnonymousIntakeShared();
    if (!(await request.claim(transaction))) return err("challenge-invalid" as const);
    await transaction.lockGroupFamily(family);
    const generations = await transaction.listGroupGenerations(family);
    const open = generations.filter((generation) => !generation.closedAt);
    if (open.length !== 1) return err("renewal-in-progress" as const);
    const current = open[0]!;
    const next: GroupGeneration = {
      groupId: generationId(family, generations[0]!.generation + 1),
      family,
      generation: generations[0]!.generation + 1,
      openedAt: dayStart(today(context)),
      overlapUntil: null,
      closeAtSize: null,
      closedAt: null,
    };
    await transaction.openGroupGeneration(next, request.credentialId, request.evidence);
    await transaction.setGroupOverlap(current.groupId, dayStart(closesBy), request.closeAtSize);
    await queueTransparencyEntry(context, transaction, "group-renewal", null, {
      family,
      closing: current.groupId,
      opened: next.groupId,
      generation: next.generation,
      closesBy,
      closeAtSize: request.closeAtSize,
    });
    return ok({ groupId: next.groupId, closesBy });
  });
}

/** The overlap's end is stored as its day at UTC midnight; it ends when that day starts on the site. */
function overlapDateReached(generation: GroupGeneration, day: Day): boolean {
  return generation.overlapUntil !== null && compareDays(day, toDayString(generation.overlapUntil)) >= 0;
}

/** Why an older generation's overlap has ended: its date came, or the newest generation reached its closing size. */
function overlapEnded(generation: GroupGeneration, day: Day, newestSize: number): "date" | "size" | undefined {
  if (overlapDateReached(generation, day)) return "date";
  if (generation.closeAtSize !== null && newestSize >= generation.closeAtSize) return "size";
  return undefined;
}

/**
 * Scheduler job: closes an older generation whose overlap has ended (its date, or the new generation's
 * logged size), once all its changes are logged and the newest meets the anonymity floor, with its public
 * `group-closed` entry. Returns how many.
 */
export async function closeEndedGenerations(context: CoreContext): Promise<number> {
  const family = MEMBERS_GROUP;
  const day = today(context);
  const open = (await context.storage.listGroupGenerations(family)).filter((generation) => !generation.closedAt);
  if (open.length < 2) return 0;
  const newestSize = (await context.storage.lastLoggedGroupRoot(open[0]!.groupId))?.size ?? 0;
  // Below the floor nobody can prove in the newest yet: the older stays, past its date, for signing and withdrawing.
  if (newestSize < context.settings().anonymityFloor) return 0;
  let closed = 0;
  for (const older of open.slice(1)) {
    const ended = overlapEnded(older, day, newestSize);
    if (!ended) continue;
    closed += await context.storage.transaction(async (transaction) => {
      // Exclusive against admissions and migrations, which hold it shared.
      await transaction.lockAnonymousIntake();
      await transaction.lockGroupFamily(family);
      await transaction.lockGroup(older.groupId);
      // Its last changes go into the log first (a later tick closes it).
      if ((await transaction.listUnloggedGroupRoots(older.groupId)).length > 0) return 0;
      const pending = (await context.intake.pendingGroup(older.groupId, transaction)).map(
        (change) => change.commitment,
      );
      const held = await transaction.commitmentBatches(older.groupId, pending);
      if (pending.some((commitment) => !held.has(commitment))) return 0;
      const last = await transaction.lastLoggedGroupRoot(older.groupId);
      await transaction.closeGroupGeneration(older.groupId, dayStart(day));
      await queueTransparencyEntry(context, transaction, "group-closed", null, {
        family,
        groupId: older.groupId,
        lastBatch: last?.batchNo ?? 0,
        finalRoot: last?.root ?? EMPTY_GROUP_ROOT,
        size: last?.size ?? 0,
        reason: ended,
      });
      return 1;
    });
  }
  return closed;
}

/**
 * The renewal in progress, for the administrator's panel: the generations, their sizes and the overlap.
 * `pastDate`: an open generation whose closing day has come (it closes once the newest meets the floor).
 */
export async function renewalStatus(context: Pick<CoreContext, "storage" | "clock" | "settings">) {
  const generations = await context.storage.listGroupGenerations(MEMBERS_GROUP);
  const day = today(context);
  return Promise.all(
    generations.map(async (generation) => ({
      groupId: generation.groupId,
      generation: generation.generation,
      openedOn: toDayString(generation.openedAt),
      closesBy: generation.overlapUntil ? toDayString(generation.overlapUntil) : null,
      closeAtSize: generation.closeAtSize,
      closedOn: generation.closedAt ? toDayString(generation.closedAt) : null,
      pastDate: !generation.closedAt && overlapDateReached(generation, day),
      members: await context.storage.countGroupLeaves(generation.groupId),
      loggedMembers: (await context.storage.lastLoggedGroupRoot(generation.groupId))?.size ?? 0,
    })),
  );
}

export interface MigrationRequest {
  /** The newest generation, which the identity moves into. */
  groupId: string;
  commitment: string;
  migration: MigrationSignature;
}

export type MigrationError = "migration-invalid" | "no-renewal" | "busy";

/**
 * Moves an identity of an older open generation into the newest. The identity's own signature over the move shows the
 * secret is held, so nobody else can move a commitment read from the public group. Idempotent: an identity already
 * moved answers the same success. The move takes one of the day's admission places, the same one for an exact retry
 * that day.
 */
export async function migrate(
  context: CoreContext,
  request: MigrationRequest,
): Promise<Result<undefined, MigrationError>> {
  if (!isIdentityCommitment(request.commitment)) return err("migration-invalid");
  const [target, ...older] = await openGroups(context, MEMBERS_GROUP);
  if (older.length === 0) return err("no-renewal");
  if (request.groupId !== target) return err("migration-invalid");
  if (!(await verifyMigration(request.commitment, target, request.migration))) return err("migration-invalid");
  let member = false;
  for (const groupId of older)
    member ||= (await context.storage.findCommitmentBatch(groupId, request.commitment)) !== undefined;
  if (!member) return err("migration-invalid");
  const day = today(context);
  const { values: limits } = await currentLimits(context);
  const operationId = migrationOperationId(target, request.commitment);
  // Already moved: by a commitment main holds, or an operation the intake holds.
  const moved = async (transaction: StorageOperations) =>
    (await transaction.hasCommitment(target, request.commitment)) ||
    (await context.intake.find(operationId, transaction));
  const locked = async (transaction: StorageOperations) => {
    await transaction.lockAnonymousIntakeShared();
    await transaction.lockMembershipIntake(MEMBERS_GROUP);
    await transaction.lockGroup(target);
  };
  // The day's place is reserved first, in its own transaction, so a move that stops before the intake has
  // it keeps its place for an exact retry that day.
  const key = await context.secretBox.mac("membership-migration-place", canonicalBytes(operationId));
  const prepared = await context.storage.transaction(async (transaction) => {
    await locked(transaction);
    if (await moved(transaction)) return "done";
    return (await transaction.reserveMigrationPlace(key, day, limits.admissionsPerDay)) ? "reserved" : "busy";
  });
  if (prepared === "busy") return err("busy");
  if (prepared === "reserved")
    await context.storage.transaction(async (transaction) => {
      await locked(transaction);
      if (await moved(transaction)) return;
      await queuePrivateGroupChange(transaction, context.intake, {
        kind: "migration",
        id: operationId,
        groupId: target,
        commitment: request.commitment,
        ...(await intakeSlot(context, transaction)),
      });
    });
  return ok(undefined);
}
