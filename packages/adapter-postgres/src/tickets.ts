// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Ticket keys, spent tickets, the issuance cache and migration places. */
import {
  KEY_PURPOSES,
  SITE_WIDE,
  type KeyPurpose,
  type EpochProtocol,
  type TicketKeyRow,
  type TicketStore,
} from "@petitions/core";
import { fromHex } from "@petitions/crypto/primitives";
import { budgetQueries } from "./budgets.ts";
import { bytes, type SqlQueries, type Row } from "./connection.ts";

/**
 * An epoch with its keys, one row: `keys` aggregates its rows of ticket_epoch_keys by purpose, each half
 * hex-encoded (jsonb holds no bytes).
 */
export const epochsWithKeys = (sql: SqlQueries) => sql`select t.epoch_id, t.issue_from, t.issue_until,
    t.redeem_until, t.protocol, t.destroyed, (select jsonb_object_agg(k.purpose, jsonb_build_object(
      'publicKeySpki', encode(k.public_key_spki, 'hex'), 'privateKeySealed', encode(k.private_key_sealed, 'hex')))
      from ticket_epoch_keys k where k.epoch_id = t.epoch_id) as keys
  from ticket_keys t`;

export function toKey(row: Row): TicketKeyRow {
  const keys = row["keys"] as Record<KeyPurpose, { publicKeySpki: string; privateKeySealed: string | null }>;
  return {
    epochId: row["epochId"] as string,
    issueFrom: row["issueFrom"] as Date,
    issueUntil: row["issueUntil"] as Date,
    redeemUntil: row["redeemUntil"] as Date,
    destroyed: row["destroyed"] as boolean,
    keys: Object.fromEntries(
      KEY_PURPOSES.map((purpose) => {
        const key = keys[purpose];
        if (!key) throw new Error(`ticket epoch ${String(row["epochId"])} has no ${purpose} key`);
        return [
          purpose,
          {
            publicKeySpki: fromHex(key.publicKeySpki),
            privateKeySealed: key.privateKeySealed === null ? null : fromHex(key.privateKeySealed),
          },
        ];
      }),
    ) as TicketKeyRow["keys"],
    protocol: row["protocol"] as EpochProtocol,
  };
}

export function ticketQueries(sql: SqlQueries): TicketStore {
  const { spendBudget } = budgetQueries(sql);
  return {
    async listTicketKeys() {
      return (await sql<Row[]>`${epochsWithKeys(sql)} order by t.issue_from`).map(toKey);
    },
    async getTicketKey(epochId) {
      const [row] = await sql<Row[]>`${epochsWithKeys(sql)} where t.epoch_id = ${epochId}`;
      return row ? toKey(row) : undefined;
    },
    async insertTicketKey(row) {
      const inserted = await sql`insert into ticket_keys (epoch_id, issue_from, issue_until, redeem_until, protocol,
          destroyed)
        values (${row.epochId}, ${row.issueFrom}, ${row.issueUntil}, ${row.redeemUntil},
          ${JSON.stringify(row.protocol)}::text::jsonb, ${row.destroyed})
        on conflict (epoch_id) do nothing returning 1`;
      if (!inserted.length) return;
      await sql`insert into ticket_epoch_keys ${sql(
        KEY_PURPOSES.map((purpose) => ({
          epoch_id: row.epochId,
          purpose,
          public_key_spki: row.keys[purpose].publicKeySpki,
          private_key_sealed: row.keys[purpose].privateKeySealed,
        })),
      )}`;
    },
    async destroyTicketKey(epochId) {
      await sql`update ticket_keys set destroyed = true where epoch_id = ${epochId}`;
      await sql`update ticket_epoch_keys set private_key_sealed = null where epoch_id = ${epochId}`;
      await sql`delete from spent_tickets where epoch_id = ${epochId}`;
      await sql`delete from spent_admissions where epoch_id = ${epochId}`;
      await sql`delete from allowance_spent where epoch_id = ${epochId}`;
    },
    async spendAllowance(epochId, tagHash, batchHash) {
      const inserted = await sql`insert into allowance_spent (epoch_id, tag_hash, batch_hash)
        values (${epochId}, ${tagHash}, ${batchHash}) on conflict (epoch_id, tag_hash) do nothing returning 1`;
      if (inserted.length > 0) return "new";
      const [row] = await sql<Row[]>`select batch_hash from allowance_spent
        where epoch_id = ${epochId} and tag_hash = ${tagHash}`;
      return row && Buffer.from(bytes(row["batchHash"])).equals(Buffer.from(batchHash)) ? "same" : "other";
    },
    async spentAllowanceBatch(epochId, tagHash) {
      const [row] = await sql<Row[]>`select batch_hash from allowance_spent
        where epoch_id = ${epochId} and tag_hash = ${tagHash}`;
      return row ? bytes(row["batchHash"]) : undefined;
    },
    async isAdmissionSpent(tokenHash) {
      return (await sql`select 1 from spent_admissions where token_hash = ${tokenHash}`).length > 0;
    },
    async spendAdmission(tokenHash, epochId) {
      const inserted = await sql`insert into spent_admissions (token_hash, epoch_id) values (${tokenHash}, ${epochId})
        on conflict (token_hash) do nothing returning 1`;
      return inserted.length > 0;
    },
    async reserveMigrationPlace(operationKey, day, maximum) {
      const [prior] = await sql`select day from scratch_migration_places where operation_key = ${operationKey}`;
      if (prior?.day === day) return true;
      if (!(await spendBudget("admission", SITE_WIDE, day, maximum))) return false;
      await sql`insert into scratch_migration_places (operation_key, day) values (${operationKey}, ${day})
        on conflict (operation_key) do update set day = excluded.day`;
      return true;
    },
    async getAdmissionUpgrade(capsuleHash) {
      const [row] = await sql<Row[]>`select blinded_hash, epoch_id from admission_upgrades
        where capsule_hash = ${capsuleHash}`;
      return row ? { blindedHash: bytes(row["blindedHash"]), epochId: row["epochId"] as string } : undefined;
    },
    async insertAdmissionUpgrade(row) {
      await sql`insert into admission_upgrades (capsule_hash, blinded_hash, epoch_id, expires_at)
        values (${row.capsuleHash}, ${row.blindedHash}, ${row.epochId}, ${row.expiresAt})`;
    },
    async getCachedIssuance(requestFingerprint, now) {
      const [row] = await sql<Row[]>`select epoch_id from ticket_issuance_cache
        where request_fingerprint = ${requestFingerprint} and expires_at > ${now}`;
      return row ? { epochId: row["epochId"] as string } : undefined;
    },
    async putCachedIssuance(row) {
      // Written after a lookup found nothing live, so a row already there has expired: it is replaced, or
      // the retry of this new acceptance would not be recognised.
      await sql`insert into ticket_issuance_cache (request_fingerprint, epoch_id, expires_at)
        values (${row.requestFingerprint}, ${row.epochId}, ${row.expiresAt})
        on conflict (request_fingerprint) do update set epoch_id = excluded.epoch_id, expires_at = excluded.expires_at
        where ticket_issuance_cache.expires_at < excluded.expires_at`;
    },
  };
}
