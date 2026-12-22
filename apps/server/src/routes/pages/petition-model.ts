// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A petition as the public pages load it, and the view model they render from it. */
import { toHex } from "@petitions/crypto/primitives";
import {
  addDays,
  floorToSlot,
  minutesFrom,
  storedDocument,
  signingOpen,
  siteDay,
  today,
  type PetitionDocument,
  type PetitionRow,
} from "@petitions/core";
import type { PetitionViewModel } from "@petitions/rendering";
import type { ServerDependencies } from "../../dependencies.ts";
import { actualNow } from "../../http.ts";

/** Whether the public clock is over two slots behind the wall clock: what the closed slots show is older than usual. */
export function publicClockDelayed(dependencies: ServerDependencies): boolean {
  const { clock, settings } = dependencies.context;
  return minutesFrom(clock.now(), 2 * settings().slotMinutes) < actualNow(dependencies);
}

/** A petition's current text, for the row its page already read. */
export async function loadPetition(dependencies: ServerDependencies, petition: PetitionRow) {
  const version = await dependencies.context.storage.getPetitionVersion(petition.id);
  const document = storedDocument(version);
  if (!version || !document) return undefined;
  return { petition, version, document };
}

export async function buildPetitionViewModel(
  dependencies: ServerDependencies,
  petition: PetitionRow,
  document: PetitionDocument,
): Promise<PetitionViewModel> {
  const { storage } = dependencies.context;
  const { slotMinutes } = dependencies.context.settings();
  const publicDay = today(dependencies.context);
  // Asked together, they reach the database in one trip.
  const [activity, profile, received, downloads, history] = await Promise.all([
    storage.submissionActivity(petition.id, addDays(publicDay, -29), publicDay),
    storage.getProfileByAccount(petition.authorAccountId),
    storage.countLoggedSubmissions(petition.id),
    storage.countRetrievals([petition.id]),
    storage.listPetitionChanges(petition.id),
  ]);
  const identity = await dependencies.hook(
    "author identity",
    dependencies.resolveAuthorIdentity?.({ accountId: petition.authorAccountId, petitionId: petition.id }),
    undefined,
  );
  return {
    document,
    slug: petition.slug,
    versionHashHex: toHex(petition.currentVersionHash),
    state: petition.state,
    publishedOn: petition.publishedOn,
    closesOn: petition.closesOn,
    closedOn: petition.closedOn,
    deliveredOn: petition.deliveredOn,
    adhesionEndsOn: petition.adhesionEndsOn,
    signable: signingOpen(petition, today(dependencies.context)),
    signaturesBlocked: petition.moderation.signaturesBlocked,
    // What the closed slots show, and since when: the counts move one slot at a time.
    counts: {
      received,
      downloads,
      delayed: publicClockDelayed(dependencies),
      slotMinutes,
      asOf: floorToSlot(dependencies.context.clock.now(), slotMinutes).toISOString(),
    },
    reviewed: petition.reviewedCount
      ? {
          count: petition.reviewedCount.count,
          day: petition.reviewedCount.day,
        }
      : null,
    milestones: petition.goals.milestones,
    author: {
      ...(identity ? { identity: { ...identity, ...(profile ? { handle: profile.handle } : {}) } } : {}),
      displayName: profile?.displayName ?? null,
      handle: profile?.handle ?? null,
      accountId: petition.authorAccountId,
    },
    activity,
    today: activity.find((row) => row.day === publicDay)?.count ?? 0,
    currentDay: publicDay,
    // Used only to suppress relative labels if publication has stalled across midnight.
    relativeDays: siteDay(dependencies.context, actualNow(dependencies)) === publicDay,
    preview: false,
    history,
  };
}

export type LoadedPetition = NonNullable<Awaited<ReturnType<typeof loadPetition>>>;
