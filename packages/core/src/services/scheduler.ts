// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The scheduler: one tick runs every job under a cluster-wide advisory
 * lock, so several server processes can run it safely. Mail is not part of it: `sendDueEmails` runs on its own.
 */
import { INTAKE_RECEIPT_RETRY_DAYS } from "../constants.ts";
import { addDays } from "../dates.ts";
import { today, type CoreContext } from "../context.ts";
import { runExploreSnapshot } from "./petitions/explore-snapshot.ts";
import { runGroupBatch } from "./membership/groups.ts";
import { applyEpochProtocol } from "./site/limits.ts";
import { closeEndedGenerations } from "./membership/renewal.ts";
import { ensureTicketEpochs } from "./membership/epoch-keys.ts";
import { runLifecycleSchedule } from "./petitions/transitions.ts";

export interface SchedulerReport {
  roots: number;
  transitions: number;
}

/**
 * Runs every scheduled job once under the cluster-wide lock, and returns `undefined` when another server holds it. A
 * failing job does not hold back the rest; the first failure is thrown after the others have run.
 */
export async function schedulerTick(context: CoreContext): Promise<SchedulerReport | undefined> {
  return context.storage.withAdvisoryLock("scheduler", async () => {
    // One failing job must not hold back the others, least of all housekeeping, which enforces the retention limits.
    let failure: unknown;
    const run = async <T>(job: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await job();
      } catch (error) {
        failure ??= error;
        return fallback;
      }
    };
    let roots: number, transitions: number;
    if (context.publishClock) {
      // The publication job is atomic and may not partially advance on failure. Housekeeping still runs.
      const published = await run(context.publishClock, { roots: 0, transitions: 0 });
      roots = published.roots;
      transitions = published.transitions;
    } else {
      await run(() => ensureTicketEpochs(context), undefined);
      await run(() => applyEpochProtocol(context), undefined);
      roots = await run(async () => (await runGroupBatch(context)).length, 0);
      await run(() => closeEndedGenerations(context), 0);
      transitions = await run(() => runLifecycleSchedule(context), 0);
      await run(() => runExploreSnapshot(context), false);
      // The direct intake's receipts, kept for the retry window as publication keeps scratch's.
      await run(
        () => context.storage.purgeIntakeReceipts(addDays(today(context), -INTAKE_RECEIPT_RETRY_DAYS)),
        undefined,
      );
    }
    await run(
      () => context.storage.purgeClosedReports(addDays(today(context), -context.config.retention.reportDaysAfterClose)),
      undefined,
    );
    await run(
      () => context.storage.purgeBudgets(addDays(today(context), -context.config.retention.emailRateTtlDays)),
      undefined,
    );
    await run(() => context.storage.purgeExpired(context.clock.now(), today(context)), undefined);
    if (failure !== undefined) throw failure;
    return { roots, transitions };
  });
}
