// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Publication: import sealed scratch batches into main under its intake lock, then advance the public cutoff. */
import {
  floorToSlot,
  minutesFrom,
  slotEnd,
  runGroupBatch,
  openGroups,
  MEMBERS_GROUP,
  flushLogs,
  runLifecycleSchedule,
  runExploreSnapshot,
  closeEndedGenerations,
  ensureTicketEpochs,
  adoptEpochProtocol,
  applyEpochProtocol,
  type CoreContext,
  type IntakeOperation,
  type StorageOperations,
  addDays,
  siteDay,
  stagedSettings,
  importIntakeOperations,
  isErased,
  signatureOperationId,
  err,
  ok,
  type Result,
} from "@petitions/core";
import { INTAKE_RECEIPT_RETRY_DAYS } from "@petitions/core/constants";
import { chunks, unbounded, type Sql, type SqlQueries } from "./connection.ts";
import { bindStorageToTransaction, createPostgresStorage } from "./storage.ts";
import { lock } from "./locks.ts";
import { batchDigest, ScratchBusy, ScratchFenced, scratchOperationShard, type SealedBatch } from "./scratch.ts";
import { readScratchShards } from "./scratch/placement/registry.ts";
import type { ObservedPublication, PublicationMarker, PublicationSink } from "./public-projection.ts";
import { beginPublicationCheck } from "./publication-check.ts";

/** What a publication's transaction did, and the replay floor it was certified before, if it advanced it. */
interface Published extends ObservedPublication {
  roots: number;
  transitions: number;
  certifiedBefore?: Date | null | undefined;
}

/** How long the last complete publication took: preparing outside main, in main, and waiting for its lock. */
export interface PublicationTiming {
  prepareMs: number;
  mainMs: number;
  lockWaitMs: number;
}

type Standing = "imported" | "late" | "fresh";

/** A waiting exclusive lock holds up new intake. Give it longer than a request, then let PostgreSQL abort the wait. */
async function lockIntakeForPublication(tx: SqlQueries): Promise<number> {
  await unbounded(tx);
  await tx`set local lock_timeout = '15s'`;
  const started = performance.now();
  await lock(tx, "anonymous-intake");
  const waited = performance.now() - started;
  await tx`set local lock_timeout = '0'`;
  return waited;
}

export function createPublisher(input: {
  main: Sql;
  /** Where the shards' owners are asked: each seals as main's registry names it where the publication reads it. */
  intake: {
    seal(cutoff: Date, storage: StorageOperations): Promise<SealedBatch[]>;
    removeImported(): Promise<void>;
  };
  /** Where the publication refreshes the published copy of groups, and records each cutoff once main commits it. */
  projection: PublicationSink;
}) {
  const { main, intake } = input;
  const { refreshPublishedGroups, observePublication } = input.projection;
  async function publish(context: CoreContext): Promise<{ roots: number; transitions: number }> {
    const complete = await publishComplete(context);
    if (complete.ok) return complete.value;
    // The seal could not be verified: only the cutoff advances, as far as the deferral limit allows.
    const slotMinutes = context.settings().slotMinutes;
    const limit = context.config.intake.maxDeferredSlots;
    const boundary = floorToSlot(context.clock.now(), slotMinutes);
    const deferred = await main.begin(async (tx) => {
      await lockIntakeForPublication(tx);
      const [state] = await tx<PublicationMarker[]>`
        select cutoff, slot_minutes, intake_replay_floor, anonymity_floor from publication_state
        where singleton for update`;
      if (!state?.intakeReplayFloor || state.slotMinutes !== slotMinutes) return undefined;
      const furthest = minutesFrom(state.intakeReplayFloor, limit * slotMinutes);
      const cutoff = boundary < furthest ? boundary : furthest;
      if (cutoff <= state.cutoff) return undefined;
      // Only the cutoff moves: no job ran, so the floor the last publication recorded stays.
      await tx`update publication_state set cutoff = ${cutoff} where singleton`;
      return { cutoff, anonymityFloor: state.anonymityFloor };
    });
    if (!deferred) throw complete.error;
    observePublication({ cutoff: deferred.cutoff, slotMinutes, anonymityFloor: deferred.anonymityFloor });
    return { roots: 0, transitions: 0 };
  }
  let lastPublicationTiming: PublicationTiming | undefined;
  /** A complete publication, or the busy scratch that kept its seal from being verified when publication may defer. */
  async function publishComplete(
    context: CoreContext,
  ): Promise<Result<{ roots: number; transitions: number }, ScratchBusy>> {
    const prepareStarted = performance.now();
    const { seal, removeImported } = intake;
    const sealed = async (boundary: Date, reader: StorageOperations): Promise<Result<SealedBatch[], ScratchBusy>> => {
      try {
        return ok(await seal(boundary, reader));
      } catch (error) {
        if (context.config.intake.maxDeferredSlots && error instanceof ScratchBusy) return err(error);
        throw error;
      }
    };
    // The closed interval's slot length: the marker records the cutoff with the length it was computed with,
    // even when this publication starts a new epoch that changes the length.
    const slotMinutes = context.settings().slotMinutes;
    const cutoff = floorToSlot(context.clock.now(), slotMinutes);
    // The epoch's parameters go into settings of the publication's own until main commits (adoptEpochProtocol
    // below).
    const staged = stagedSettings(context);
    // Prepare the closed slot, and check its digests, before locking main. The locked pass covers intake committed
    // meanwhile and only checks batches that appeared since.
    const verify = (batch: SealedBatch) => {
      if (batch.digest !== batchDigest(batch.operations)) throw new Error("sealed intake batch digest mismatch");
      return { batch, digests: batch.operations.map((op) => batchDigest([op])) };
    };
    const preparedBatches = await sealed(cutoff, createPostgresStorage(main));
    if (!preparedBatches.ok) return preparedBatches;
    const prepared = new Map(preparedBatches.value.map((batch) => [batch.id, verify(batch)]));
    /** Whether a batch is in main once it commits: the owners then forget what main holds. */
    let importedBatches = false;
    const mainStarted = performance.now();
    let lockWaitMs = 0;
    const transacted = await main.begin(async (tx): Promise<Result<Published, ScratchBusy>> => {
      lockWaitMs = await lockIntakeForPublication(tx);
      const sql = tx;
      const storage = bindStorageToTransaction(sql);
      const [state] = await tx<PublicationMarker[]>`
        select cutoff, slot_minutes, intake_replay_floor, anonymity_floor from publication_state
        where singleton for update`;
      const publicationDay = siteDay(context, cutoff);
      // The replay floor certifies that every acknowledged operation up to it was imported, so an operation
      // whose final state main already shows is a no-op and can never supply replacement bytes.
      async function finalizedBeforeFloor(op: IntakeOperation): Promise<boolean> {
        if (op.kind === "admission" || op.kind === "migration") return storage.hasCommitment(op.groupId, op.commitment);
        // Only a signature named by its body's hash stands on its row: compaction drops exactly those receipts.
        if (op.kind === "submission" && op.id === signatureOperationId(op.row.submissionHash)) {
          const [published] = await tx`select 1 from submissions where id = ${op.row.id}
            and petition_id = ${op.row.petitionId} and submission_hash = ${op.row.submissionHash}`;
          if (published) return true;
        }
        const petition = await storage.getPetition(op.row.petitionId);
        if (!petition || isErased(petition)) return true;
        if (op.kind === "submission") return false;
        const [notice] = await tx`select 1 from withdrawal_notices where id = ${op.row.id}
          and petition_id = ${op.row.petitionId}`;
        return Boolean(notice);
      }
      /** Where an operation stands against main: imported before, too late to import, or fresh. */
      async function standing(op: IntakeOperation, digest: string, receipt: string | undefined): Promise<Standing> {
        if (receipt !== undefined) {
          if (receipt !== digest) throw new Error("replayed intake operation does not match its receipt");
          return "imported";
        }
        if (state?.intakeReplayFloor && slotEnd(op) <= state.intakeReplayFloor)
          return (await finalizedBeforeFloor(op)) ? "imported" : "late";
        return advancesCutoff ? "fresh" : "late";
      }
      if (state && cutoff < state.cutoff) return ok({ roots: 0, transitions: 0, ...state });
      // Under the lock no shard changes owner: every shard is sealed by the owner main names, and none is left out.
      const sealedBatches = await sealed(cutoff, storage);
      if (!sealedBatches.ok) return sealedBatches;
      const batches = sealedBatches.value;
      const owners = new Map((await readScratchShards(sql)).map((row) => [row.shard, row]));
      const advancesCutoff = !state || (state.intakeReplayFloor ?? state.cutoff).getTime() < cutoff.getTime();
      const operations: IntakeOperation[] = [];
      const batchReceipts = new Map<string, string>();
      for (const ids of chunks(
        batches.map((batch) => batch.id),
        5000,
      ))
        for (const row of await tx<{ id: string; digest: string }[]>`
          select id, digest from intake_batches where id in ${tx(ids)}`)
          batchReceipts.set(row.id, row.digest);
      for (const sealedBatch of batches) {
        const known = prepared.get(sealedBatch.id);
        const { batch, digests } = known && known.batch.digest === sealedBatch.digest ? known : verify(sealedBatch);
        const certificate = sealedBatch.certificate;
        const registered = certificate && owners.get(certificate.shard);
        if (
          !registered ||
          certificate.owner !== registered.owner ||
          certificate.epoch !== registered.epoch ||
          batch.operations.some((operation) => scratchOperationShard(operation) !== certificate.shard)
        )
          throw new ScratchFenced("sealed batch was not sealed by its shard's owner in main's registry");
        const old = batchReceipts.get(batch.id);
        if (old !== undefined) {
          if (old !== batch.digest) throw new Error("sealed intake batch changed");
          importedBatches = true;
          continue;
        }
        const eligible = batch.operations.filter((op) => slotEnd(op) <= cutoff);
        if (!eligible.length) continue;
        if (eligible.length !== batch.operations.length)
          throw new ScratchBusy("a later publication prepared a batch spanning this cutoff");
        // One read for the batch's receipts. Earlier batches of this transaction are already written.
        const receipts = new Map<string, string>();
        for (const ids of chunks(
          batch.operations.map((op) => op.id),
          5000,
        ))
          for (const row of await tx<{ id: string; digest: string }[]>`
            select id, digest from intake_operations where id in ${tx(ids)}`)
            receipts.set(row.id, row.digest);
        const fresh: { id: string; batch_id: string; digest: string; outcome: string; day: string }[] = [];
        for (const [index, op] of batch.operations.entries()) {
          const digest = digests[index]!;
          switch (await standing(op, digest, receipts.get(op.id))) {
            case "imported":
              break;
            case "late":
              throw new Error("late intake operation at a complete cutoff");
            case "fresh":
              // A second copy inside one batch meets the first copy's receipt.
              receipts.set(op.id, digest);
              fresh.push({ id: op.id, batch_id: batch.id, digest, outcome: "published", day: publicationDay });
              operations.push(op);
          }
        }
        if (fresh.length) {
          await tx`insert into intake_batches (id, digest, cutoff)
            values (${batch.id}, ${batch.digest}, ${cutoff})`;
          for (const rows of chunks(fresh, 5000))
            await tx`insert into intake_operations ${tx(rows, "id", "batch_id", "digest", "outcome", "day")}`;
        }
        importedBatches = true;
      }
      if (!advancesCutoff) {
        return ok({
          roots: 0,
          transitions: 0,
          cutoff: state!.cutoff as Date,
          slotMinutes: Number(state!.slotMinutes),
          anonymityFloor: state!.anonymityFloor,
        });
      }
      // The groups the jobs below log: open generations, read before the import adds to them.
      const check = await beginPublicationCheck(tx, cutoff, operations, await openGroups({ storage }, MEMBERS_GROUP));
      // The same import the direct intake makes, for the whole closed interval at once. A spend found used
      // aborts the transaction: acceptance checked main for it, so the whole batch waits.
      const imported = await importIntakeOperations(storage, operations, {
        publicationDay,
        petitionLock: "update",
      });
      if (!imported.ok) throw new Error(`conflicting ${imported.error}`);
      const { suppressed } = imported.value;
      const jobContext: CoreContext = {
        ...context,
        ...staged,
        storage,
        clock: { now: () => new Date(cutoff.getTime() - 1) },
      };
      if (suppressed.length)
        // One array parameter: a removed petition can suppress more operations than PostgreSQL allows parameters.
        await tx`update intake_operations set outcome = 'suppressed' where id = any(${suppressed}::text[])`;
      await ensureTicketEpochs(jobContext);
      await applyEpochProtocol(jobContext);
      const roots = (await runGroupBatch(jobContext)).length;
      await closeEndedGenerations(jobContext);
      const transitions = await runLifecycleSchedule(jobContext);
      // Flush the complete closed interval after generating its public mutations.
      await flushLogs({ ...jobContext, clock: { now: () => cutoff } });
      await runExploreSnapshot(jobContext);
      await refreshPublishedGroups(sql);
      // The floor the jobs above ran with (the epoch's, staged), which the writer takes once main commits: a
      // public read of this cutoff applies it, and a replica still on the earlier cutoff applies that one's.
      const anonymityFloor = staged.settings().anonymityFloor;
      const [marker] = await tx<PublicationMarker[]>`update publication_state set cutoff = ${cutoff},
        slot_minutes = ${slotMinutes}, intake_replay_floor = ${cutoff}, anonymity_floor = ${anonymityFloor}
        where singleton returning cutoff, slot_minutes, intake_replay_floor, anonymity_floor`;
      await check(suppressed, state, marker!);
      return ok({ roots, transitions, cutoff, slotMinutes, anonymityFloor, certifiedBefore: state?.intakeReplayFloor });
    });
    if (!transacted.ok) return transacted;
    const result = transacted.value;
    adoptEpochProtocol(context, staged.settings());
    lastPublicationTiming = {
      prepareMs: Math.round(mainStarted - prepareStarted),
      mainMs: Math.round(performance.now() - mainStarted),
      lockWaitMs: Math.round(lockWaitMs),
    };
    observePublication({
      cutoff: result.cutoff,
      slotMinutes: result.slotMinutes,
      anonymityFloor: result.anonymityFloor,
    });
    // Main COMMIT (and configured synchronous replica durability) precedes scratch cleanup.
    if (importedBatches) await removeImported();
    // Housekeeping, after the intake lock: a batch's envelope is redundant once its cutoff was certified by an
    // earlier commit. Its operation receipts still prove exact retries.
    if (result.certifiedBefore) {
      const certified = result.certifiedBefore;
      await main.begin(async (tx) => {
        const compactable = await tx<{ id: string }[]>`select id from intake_batches
          where cutoff <= ${certified} order by cutoff, id limit 128`;
        if (!compactable.length) return;
        const ids = compactable.map(({ id }) => id);
        await tx`delete from intake_operations as receipt where receipt.batch_id in ${tx(ids)}
          and exists (select 1 from submissions where encode(submission_hash, 'hex') = receipt.id)`;
        await tx`delete from intake_batches where id in ${tx(ids)}`;
      });
      const publicationDay = siteDay(context, result.cutoff);
      await createPostgresStorage(main).purgeIntakeReceipts(addDays(publicationDay, -INTAKE_RECEIPT_RETRY_DAYS));
    }
    return ok({ roots: result.roots, transitions: result.transitions });
  }
  return { publish, lastPublicationTiming: () => lastPublicationTiming };
}
