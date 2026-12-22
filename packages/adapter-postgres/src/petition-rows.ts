// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Petition rows as the petitions queries read them, and their mappers to the core's row types. */
import type { AdministratorRow, ModerationActionRow, ModerationState, PetitionRow } from "@petitions/core";
import { bytes } from "./connection.ts";

/*
 * Rows as postgres.js returns them here (see connection.ts): camelCase columns, dates as "YYYY-MM-DD", bytea as
 * bytes, jsonb parsed. The declared shapes let the compiler check each mapper; SQL still has to return them.
 */
export interface PetitionsRow {
  id: string;
  slug: string;
  state: PetitionRow["state"];
  currentVersionHash: Uint8Array;
  authorAccountId: string;
  petitionPublicKey: Uint8Array;
  eligibleGroup: string;
  guestSignatures: boolean;
  locale: string;
  title: string;
  summary: string;
  recipient: string;
  adhesionDays: number;
  publishedOn: string | null;
  closesOn: string;
  extended: boolean;
  closedOn: string | null;
  deliveredOn: string | null;
  admittedOn: string | null;
  adhesionEndsOn: string | null;
  archivedOn: string | null;
  purgedOn: string | null;
  goals: PetitionRow["goals"];
  privkeyWraps: PetitionRow["privateKeyWraps"];
  reviewedCount: PetitionRow["reviewedCount"] | null;
  reopenAllowed: boolean;
  moderationHidden: boolean;
  signaturesBlocked: boolean;
  removedOn: string | null;
  moderationRevision: number;
}

/** The listing columns (SUMMARY_COLUMNS), and what Explore adds to them. */
export type SummaryRow = Pick<
  PetitionsRow,
  | "id"
  | "slug"
  | "title"
  | "summary"
  | "state"
  | "closesOn"
  | "adhesionEndsOn"
  | "publishedOn"
  | "locale"
  | "moderationHidden"
  | "signaturesBlocked"
  | "removedOn"
  | "moderationRevision"
> & { milestones: unknown; submissionCount: number; receivedRecently?: number; translation?: unknown };

export interface ModerationActionsRow {
  id: string;
  petitionId: string;
  action: ModerationActionRow["action"];
  category: string | null;
  policyVersion: string;
  note: string;
  actor: ModerationActionRow["actor"];
  credentialId: string | null;
  evidence: string;
  revision: number;
  day: string;
  nonceHash: Uint8Array | null;
  requestHash: Uint8Array | null;
}

export interface AdministratorTableRow {
  accountId: string;
  setupPending: boolean;
  setupExpiresAt: Date | null;
}

export interface PetitionVersionsRow {
  petitionId: string;
  versionHash: Uint8Array;
  document: string | null;
  publishEvidence: string;
  day: string;
}

export interface PetitionChangesRow {
  petitionId: string;
  seq: number;
  day: string;
  kind: string;
  content: string;
  evidence: string;
}

export function toPetition(row: PetitionsRow): PetitionRow {
  return {
    id: row.id,
    slug: row.slug,
    state: row.state,
    currentVersionHash: bytes(row.currentVersionHash),
    authorAccountId: row.authorAccountId,
    petitionPublicKey: bytes(row.petitionPublicKey),
    eligibleGroup: row.eligibleGroup,
    guestSignatures: row.guestSignatures,
    locale: row.locale,
    title: row.title,
    summary: row.summary,
    recipient: row.recipient,
    adhesionDays: row.adhesionDays,
    reopenAllowed: row.reopenAllowed,
    publishedOn: row.publishedOn,
    closesOn: row.closesOn,
    extended: row.extended,
    closedOn: row.closedOn,
    deliveredOn: row.deliveredOn,
    admittedOn: row.admittedOn,
    adhesionEndsOn: row.adhesionEndsOn,
    archivedOn: row.archivedOn,
    purgedOn: row.purgedOn,
    goals: row.goals,
    privateKeyWraps: row.privkeyWraps,
    reviewedCount: row.reviewedCount ?? null,
    moderation: toModeration(row),
  };
}

export function toModerationAction(row: ModerationActionsRow): ModerationActionRow {
  return {
    id: row.id,
    petitionId: row.petitionId,
    action: row.action,
    category: row.category,
    policyVersion: row.policyVersion,
    note: row.note,
    actor: row.actor,
    credentialId: row.credentialId,
    evidence: row.evidence,
    revision: row.revision,
    day: row.day,
    nonceHash: row.nonceHash ? bytes(row.nonceHash) : null,
    requestHash: row.requestHash ? bytes(row.requestHash) : null,
  };
}

export function toAdministrator(row: AdministratorTableRow): AdministratorRow {
  return {
    accountId: row.accountId,
    setupPending: row.setupPending === true,
    setupExpiresAt: (row.setupExpiresAt ?? null) as Date | null,
  };
}

export function toModeration(
  row: Pick<PetitionsRow, "moderationHidden" | "signaturesBlocked" | "removedOn" | "moderationRevision">,
): ModerationState {
  return {
    hidden: row.moderationHidden === true,
    signaturesBlocked: row.signaturesBlocked === true,
    removedOn: row.removedOn ?? null,
    revision: row.moderationRevision ?? 0,
  };
}
