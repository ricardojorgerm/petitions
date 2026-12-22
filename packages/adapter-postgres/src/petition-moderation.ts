// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Moderation and the administrator: moderation state and actions, the daily quota, removals and erasure, and the
 * administrator's row.
 */
import { REMOVAL_KEEPS_KIND, removalRedaction, type PetitionStore } from "@petitions/core";
import type { SqlQueries } from "./connection.ts";
import {
  type AdministratorTableRow,
  type ModerationActionsRow,
  toAdministrator,
  toModerationAction,
} from "./petition-rows.ts";
import { lock } from "./locks.ts";
import { endSharedLists } from "./shared-lists.ts";

/** The moderation queries, which `petitionQueries` spreads into the petition store. */
/**
 * What a purge and an erasure both clear: the sealed signatures and notices, the keys, retrieval resumes, and shared
 * lists, whose files the sweep then removes.
 */
export async function clearPetitionPayload(sql: SqlQueries, petitionId: string): Promise<void> {
  await sql`update submissions set ciphertext = null, sealed_statement = null where petition_id = ${petitionId}`;
  await sql`update withdrawal_notices set sealed_statement = null where petition_id = ${petitionId}`;
  await sql`update petitions set privkey_wraps = '[]'::jsonb where id = ${petitionId}`;
  await sql`update retrievals set resume_token_hash = null, resume_expires = null where petition_id = ${petitionId}`;
  await endSharedLists(sql, sql`petition_id = ${petitionId}`);
}

export function petitionModerationQueries(
  sql: SqlQueries,
): Pick<
  PetitionStore,
  | "updateModeration"
  | "insertModerationAction"
  | "findModerationActionByNonce"
  | "listRecentModerationActions"
  | "getAdministrator"
  | "lockAdministrator"
  | "putAdministrator"
  | "lockModerationQuota"
  | "listHiddenOnlyBy"
  | "listModerationActions"
  | "countModerationActions"
  | "insertRemoval"
  | "erasePetition"
> {
  return {
    async updateModeration(id, moderation) {
      await sql`update petitions set
          moderation_hidden = ${moderation.hidden}, signatures_blocked = ${moderation.signaturesBlocked},
          removed_on = ${moderation.removedOn}, moderation_revision = ${moderation.revision}
        where id = ${id}`;
    },
    async insertModerationAction(row) {
      await sql`insert into moderation_actions
          (id, petition_id, action, category, policy_version, note, actor, credential_id, evidence, revision, day,
            nonce_hash, request_hash)
        values (${row.id}, ${row.petitionId}, ${row.action}, ${row.category}, ${row.policyVersion}, ${row.note},
          ${row.actor}, ${row.credentialId}, ${row.evidence}, ${row.revision}, ${row.day}, ${row.nonceHash},
          ${row.requestHash})`;
    },
    async findModerationActionByNonce(nonceHash) {
      const [row] = await sql<ModerationActionsRow[]>`select * from moderation_actions where nonce_hash = ${nonceHash}`;
      return row ? toModerationAction(row) : undefined;
    },
    async listRecentModerationActions(limit) {
      const rows = await sql<
        ModerationActionsRow[]
      >`select * from moderation_actions order by day desc, revision desc, id limit ${limit}`;
      return rows.map(toModerationAction);
    },
    async getAdministrator() {
      const [row] = await sql<AdministratorTableRow[]>`select * from administrator`;
      return row ? toAdministrator(row) : undefined;
    },
    async lockAdministrator() {
      const [row] = await sql<AdministratorTableRow[]>`select * from administrator for update`;
      return row ? toAdministrator(row) : undefined;
    },
    async putAdministrator(row) {
      await sql`insert into administrator (singleton, account_id, setup_pending, setup_expires_at)
        values (true, ${row.accountId}, ${row.setupPending}, ${row.setupExpiresAt})
        on conflict (singleton) do update set account_id = excluded.account_id,
          setup_pending = excluded.setup_pending, setup_expires_at = excluded.setup_expires_at`;
    },
    async lockModerationQuota(actor, day) {
      await lock(sql, "moderation-quota", `${actor}:${day}`);
    },
    async listHiddenOnlyBy(actor) {
      const rows = await sql<{ id: string }[]>`select p.id from petitions p
        where p.moderation_hidden and p.removed_on is null
          and exists (select 1 from moderation_actions a where a.petition_id = p.id and a.actor = ${actor})
          and not exists (select 1 from moderation_actions a where a.petition_id = p.id and a.actor <> ${actor})
        order by (select max(a.day) from moderation_actions a where a.petition_id = p.id) desc, p.id`;
      return rows.map((row) => row.id);
    },
    async listModerationActions(petitionId) {
      const rows = await sql<ModerationActionsRow[]>`select * from moderation_actions where petition_id = ${petitionId}
        order by revision`;
      return rows.map(toModerationAction);
    },
    async countModerationActions(actor, day) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from moderation_actions
        where actor = ${actor} and day = ${day}`;
      return row?.count ?? 0;
    },
    async insertRemoval(petitionId, removalId, day) {
      await sql`insert into removals (petition_id, removal_id, day) values (${petitionId}, ${removalId}, ${day})`;
    },
    async erasePetition(petitionId, removalId) {
      await sql`update petition_versions set document = null where petition_id = ${petitionId}`;
      // The search index is generated from these columns and empties with them.
      await sql`update petitions set title = '', summary = '', recipient = '', reviewed_count = null
        where id = ${petitionId}`;
      await clearPetitionPayload(sql, petitionId);
      await sql`update petition_changes set content = ${removalRedaction(removalId)}
        where petition_id = ${petitionId} and kind <> ${REMOVAL_KEEPS_KIND}`;
      await sql`delete from explore_snapshot where petition_id = ${petitionId}`;
    },
  };
}
