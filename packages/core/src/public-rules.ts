// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Core's rules as questions anyone reading the site's public answers asks (the monitor), instead of retyping them. */
import { computeVersionHash, toHex } from "@petitions/crypto";
import { ERROR_STATUS } from "./errors.ts";
import { GROUP_FILL_WARNING } from "./services/membership/capacity.ts";

export { MEMBERS_GROUP } from "./constants.ts";

/** How full a group is, and whether it is time for a renewal (a new generation) to make room. */
export function groupFill(leafCount: number, capacity: number): { share: number; needsRenewal: boolean } {
  const share = leafCount / capacity;
  return { share, needsRenewal: share >= GROUP_FILL_WARNING };
}

/** The headers by which a split site says how complete its public reads are. */
export const COMPLETENESS_HEADERS = {
  counts: "x-petitions-counts",
  completeThrough: "x-petitions-complete-through",
} as const;

/**
 * What an answer says of the publication behind it: "complete" through a time, "provisional" (through a time too,
 * when it names a valid one), or "unstated" when it names no valid time and is not provisional.
 */
export function readCompleteness(headers: Pick<Headers, "get">): {
  status: "complete" | "provisional" | "unstated";
  through: string | undefined;
} {
  const named = headers.get(COMPLETENESS_HEADERS.completeThrough);
  const through = named !== null && Number.isFinite(Date.parse(named)) ? named : undefined;
  if (headers.get(COMPLETENESS_HEADERS.counts) === "provisional") return { status: "provisional", through };
  return { status: through ? "complete" : "unstated", through };
}

/** The refusals by which the site says a petition's document is not there. */
const ABSENCES = ["petition-not-found", "petition-removed"] as const;

/** Whether an answer is the site's own word that a petition is absent: one of those refusals, under its own status. */
export const isAbsenceAnswer = (status: number, body: unknown): boolean =>
  ABSENCES.some((code) => ERROR_STATUS[code] === status && (body as { error?: unknown } | undefined)?.error === code);

/**
 * Whether a petition document, as the site serves it, is the one its publication logged: the same petition and
 * version, the version hash its content's own, and the author's passkey the one the publication names.
 */
export async function documentMatchesPublication(
  served: { document: string; versionHash: string; petitionId: string },
  logged: { petitionId: string; versionHash: string; credentialPublicKey: string },
): Promise<boolean> {
  try {
    const document = JSON.parse(served.document) as { petitionId: unknown; author: { credentialPublicKey: unknown } };
    return (
      served.petitionId === logged.petitionId &&
      document.petitionId === logged.petitionId &&
      served.versionHash === logged.versionHash &&
      toHex(await computeVersionHash(document)) === logged.versionHash &&
      document.author.credentialPublicKey === logged.credentialPublicKey
    );
  } catch {
    // A malformed served document is not the logged one.
    return false;
  }
}
