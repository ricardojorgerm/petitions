// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Group commitments and published roots, and the transparency log.
 * Leaves follow arrival order: change by change (each admission is its own change), and by value within
 * a change the scheduler made from several pending commitments.
 */
import type {
  CommitmentBatch,
  GroupGeneration,
  GroupRootRow,
  GroupStore,
  QueuedTransparencyRow,
  TransparencyRow,
  TransparencyStore,
} from "@petitions/core";
import { bytes, type SqlQueries } from "./connection.ts";
import { lock } from "./locks.ts";
import { slotsClosedBy } from "./submissions.ts";

/*
 * Rows as these queries read them (see connection.ts): camelCase columns, bytea as bytes. The declared shapes let
 * the compiler check each mapper; SQL still has to return them.
 */
export interface GroupsTableRow {
  id: string;
  family: string;
  generation: number;
  openedAt: Date;
  overlapUntil: Date | null;
  closeAtSize: number | null;
  closedAt: Date | null;
}

export interface GroupRootsTableRow {
  groupId: string;
  batchNo: number;
  root: string;
  size: number;
  slotNo: number;
  slotMinutes: number;
  logged: boolean;
}

type CommitmentRow = { batchNo: number; commitment: string };

interface TransparencyTableRow {
  seq: number | string;
  day: string;
  kind: TransparencyRow["kind"];
  petitionId: string | null;
  payload: string;
  entryHash: Uint8Array;
}

export function toGeneration(row: GroupsTableRow): GroupGeneration {
  return {
    groupId: row.id,
    family: row.family,
    generation: row.generation,
    openedAt: row.openedAt,
    overlapUntil: row.overlapUntil,
    closeAtSize: row.closeAtSize,
    closedAt: row.closedAt,
  };
}

export function toRoot(row: GroupRootsTableRow): GroupRootRow {
  return {
    groupId: row.groupId,
    batchNo: row.batchNo,
    root: row.root,
    size: row.size,
    slotNo: row.slotNo,
    slotMinutes: row.slotMinutes,
    logged: row.logged,
  };
}

export function groupQueries(sql: SqlQueries): GroupStore {
  // A commitment repeated in the list, or already in the group, is not counted.
  async function insertCommitments(groupId: string, commitments: string[]): Promise<number> {
    const inserted = await sql`insert into identity_commitments (group_id, commitment)
      select ${groupId}, unnest(${commitments}::text[]) on conflict (group_id, commitment) do nothing returning 1`;
    return inserted.length;
  }

  return {
    async insertCommitment(row) {
      return (await insertCommitments(row.groupId, [row.commitment])) > 0;
    },
    insertCommitments,
    async hasCommitment(groupId, commitment) {
      const [row] =
        await sql`select 1 from identity_commitments where group_id = ${groupId} and commitment = ${commitment}`;
      return row !== undefined;
    },
    async commitmentBatches(groupId, commitments) {
      const rows = await sql<{ commitment: string; batchNo: number | null }[]>`select commitment, batch_no
        from identity_commitments where group_id = ${groupId} and commitment = any(${[...commitments]}::text[])`;
      return new Map(rows.map((row) => [row.commitment, row.batchNo]));
    },
    async listGroupGenerations(family) {
      const rows = await sql<
        GroupsTableRow[]
      >`select id, family, generation, opened_at, overlap_until, close_at_size, closed_at
        from groups where family = ${family} order by generation desc`;
      return rows.map(toGeneration);
    },
    async lockGroupFamily(family) {
      await lock(sql, "group-family", family);
    },
    async openGroupGeneration(row, startedBy, evidence) {
      await sql`insert into groups (id, family, generation, opened_at, started_by, evidence)
        values (${row.groupId}, ${row.family}, ${row.generation}, ${row.openedAt}, ${startedBy}, ${evidence})`;
    },
    async setGroupOverlap(groupId, overlapUntil, closeAtSize) {
      await sql`update groups set overlap_until = ${overlapUntil}, close_at_size = ${closeAtSize} where id = ${groupId}`;
    },
    async closeGroupGeneration(groupId, closedAt) {
      await sql`update groups set closed_at = ${closedAt} where id = ${groupId} and closed_at is null`;
    },
    async assignPendingToBatch(groupId, batchNo) {
      const added = await sql`update identity_commitments set batch_no = ${batchNo}
        where group_id = ${groupId} and batch_no is null returning 1`;
      return added.length > 0;
    },
    async listCommitmentBatches(groupId, afterBatch, throughBatch) {
      const rows = await sql<CommitmentRow[]>`select batch_no, commitment from identity_commitments
        where group_id = ${groupId} and batch_no > ${afterBatch} and batch_no <= ${throughBatch}
        order by batch_no, commitment`;
      const batches: CommitmentBatch[] = [];
      for (const { batchNo, commitment } of rows) {
        let batch = batches.at(-1);
        if (batch?.batchNo !== batchNo) {
          batch = { batchNo, commitments: [] };
          batches.push(batch);
        }
        batch.commitments.push(commitment);
      }
      return batches;
    },
    async listGroupLeaves(groupId, throughBatch) {
      const rows = await sql<CommitmentRow[]>`select batch_no, commitment from identity_commitments
        where group_id = ${groupId} and batch_no ${throughBatch === undefined ? sql`is not null` : sql`<= ${throughBatch}`}
        order by batch_no, commitment`;
      return rows.map(({ commitment, batchNo }) => ({ commitment, batchNo }));
    },
    async insertGroupRoot(row, edge) {
      await sql`with previous as (
          update group_roots set edge = null where group_id = ${row.groupId} and batch_no = ${row.batchNo - 1}
        )
        insert into group_roots (group_id, batch_no, root, size, slot_no, slot_minutes, edge)
        values (${row.groupId}, ${row.batchNo}, ${row.root}, ${row.size}, ${row.slotNo}, ${row.slotMinutes},
          ${edge ? [...edge] : null}::text[])`;
    },
    async groupRootEdge(groupId, batchNo) {
      const [row] = await sql<{ edge: string[] | null }[]>`select edge from group_roots
        where group_id = ${groupId} and batch_no = ${batchNo}`;
      return row?.edge ?? undefined;
    },
    async latestGroupRoot(groupId, closedBy) {
      const [row] = await sql<GroupRootsTableRow[]>`select * from group_roots where group_id = ${groupId}
        ${closedBy === undefined ? sql`` : sql`and ${slotsClosedBy(sql, closedBy)}`}
        order by batch_no desc limit 1`;
      return row ? toRoot(row) : undefined;
    },
    async findCommitmentBatch(groupId, commitment) {
      const [row] = await sql<Pick<CommitmentRow, "batchNo">[]>`select batch_no from identity_commitments
        where group_id = ${groupId} and commitment = ${commitment} and batch_no is not null`;
      return row?.batchNo;
    },
    async lockGroup(groupId) {
      await sql`select 1 from groups where id = ${groupId} for update`;
    },
    async getGroupRoot(groupId, batchNo) {
      const [row] = await sql<
        GroupRootsTableRow[]
      >`select * from group_roots where group_id = ${groupId} and batch_no = ${batchNo}`;
      return row ? toRoot(row) : undefined;
    },
    async lastLoggedGroupRoot(groupId) {
      const [row] = await sql<GroupRootsTableRow[]>`select * from group_roots where group_id = ${groupId} and logged
        order by batch_no desc limit 1`;
      return row ? toRoot(row) : undefined;
    },
    async listUnloggedGroupRoots(groupId) {
      const rows = await sql<GroupRootsTableRow[]>`select * from group_roots where group_id = ${groupId} and not logged
        order by batch_no`;
      return rows.map(toRoot);
    },
    async markGroupRootsLogged(groupId, upToBatch) {
      await sql`update group_roots set logged = true where group_id = ${groupId} and batch_no <= ${upToBatch}`;
    },
    async listGroupOperations(groupId, afterBatch, throughBatch, limit) {
      const roots = await sql<GroupRootsTableRow[]>`select * from group_roots where group_id = ${groupId}
        and batch_no > ${afterBatch} and batch_no <= ${throughBatch} order by batch_no limit ${limit}`;
      if (roots.length === 0) return [];
      const last = roots.at(-1)!.batchNo;
      const leaves = await sql<CommitmentRow[]>`select commitment, batch_no from identity_commitments
        where group_id = ${groupId} and batch_no > ${afterBatch} and batch_no <= ${last} order by batch_no, commitment`;
      const additionsByBatch = new Map<number, string[]>();
      for (const { batchNo, commitment } of leaves) {
        const additions = additionsByBatch.get(batchNo);
        if (additions) additions.push(commitment);
        else additionsByBatch.set(batchNo, [commitment]);
      }
      return roots.map(({ batchNo, root, size, slotNo }) => ({
        batchNo,
        added: additionsByBatch.get(batchNo) ?? [],
        root,
        size,
        slotNo,
      }));
    },
    async findGroupRoot(groupId, root) {
      const [row] = await sql<
        GroupRootsTableRow[]
      >`select * from group_roots where group_id = ${groupId} and root = ${root}
        order by batch_no desc limit 1`;
      return row ? toRoot(row) : undefined;
    },
    async countGroupLeaves(groupId) {
      const [row] = await sql<{ count: number }[]>`select count(*)::int as count from identity_commitments
        where group_id = ${groupId} and batch_no is not null`;
      return row!.count;
    },
  };
}

export function transparencyQueries(sql: SqlQueries): TransparencyStore {
  return {
    async queueTransparency(row) {
      await sql`insert into transparency_queue (id, slot_no, slot_minutes, day, kind, petition_id, payload)
        values (coalesce(${row.id ?? null}::uuid, gen_random_uuid()), ${row.slotNo}, ${row.slotMinutes}, ${row.day}, ${row.kind}, ${row.petitionId}, ${row.payload})`;
    },
    async takeQueuedTransparency(closedBy) {
      const rows = await sql<
        QueuedTransparencyRow[]
      >`delete from transparency_queue where ${slotsClosedBy(sql, closedBy)}
        returning slot_no, slot_minutes, day, kind, petition_id, payload`;
      return [...rows];
    },
    async lockTransparencyLog() {
      await lock(sql, "transparency-log");
      const [row] = await sql<
        Pick<TransparencyTableRow, "seq" | "entryHash">[]
      >`select seq, entry_hash from transparency_log order by seq desc limit 1`;
      return row ? { seq: Number(row.seq), entryHash: bytes(row.entryHash) } : undefined;
    },
    async insertTransparencyEntry(row) {
      await sql`insert into transparency_log (seq, day, kind, petition_id, payload, entry_hash)
        values (${row.seq}, ${row.day}, ${row.kind}, ${row.petitionId}, ${row.payload}, ${row.entryHash})`;
    },
    async listTransparency(afterSeq, limit) {
      return (
        await sql<
          TransparencyTableRow[]
        >`select * from transparency_log where seq > ${afterSeq} order by seq limit ${limit}`
      ).map(toTransparencyRow);
    },
    async listRetiredTransparency(generation, afterSeq, limit) {
      return (
        await sql<
          TransparencyTableRow[]
        >`select * from transparency_log_retired where generation = ${generation} and seq > ${afterSeq}
          order by seq limit ${limit}`
      ).map(toTransparencyRow);
    },
  };
}

function toTransparencyRow(row: TransparencyTableRow): TransparencyRow {
  return {
    seq: Number(row.seq),
    day: row.day,
    kind: row.kind,
    petitionId: row.petitionId,
    payload: row.payload,
    entryHash: bytes(row.entryHash),
  };
}
