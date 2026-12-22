// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Shared lists (migration 007): the site's record of the locked files the list store keeps. */
import type postgres from "postgres";
import type { SharedListRow, SharedListStore } from "@petitions/core";
import type { SqlQueries } from "./connection.ts";

/** Ends the lists `which` selects: a live one is gone, an uploading one dropped; either way the author's link goes. */
export const endSharedLists = (sql: SqlQueries, which: postgres.PendingQuery<postgres.Row[]>) =>
  sql`update shared_lists set state = case state when 'live' then 'gone' else 'dropped' end, author_link = null
    where state in ('uploading', 'live') and ${which}`;

export function sharedListQueries(sql: SqlQueries): SharedListStore {
  const one = async (which: postgres.PendingQuery<postgres.Row[]>) =>
    (await sql<SharedListRow[]>`select * from shared_lists where ${which}`)[0];
  return {
    getSharedList: (fileId) => one(sql`file_id = ${fileId}`),
    findSharedList: (petitionId, state) => one(sql`petition_id = ${petitionId} and state = ${state}`),
    lockSharedList: (petitionId, state) => one(sql`petition_id = ${petitionId} and state = ${state} for update`),
    async sharedListOfOpening(petitionId, exportNo) {
      const rows = await sql`select 1 from shared_lists
        where petition_id = ${petitionId} and export_no = ${exportNo} and state in ('live', 'gone')`;
      return rows.length > 0;
    },
    async insertSharedList(row) {
      await sql`insert into shared_lists (file_id, petition_id, export_no, allowed_bytes, expires_on, author_link)
        values (${row.fileId}, ${row.petitionId}, ${row.exportNo}, ${row.allowedBytes}, ${row.expiresOn}, ${row.authorLink})`;
    },
    async recordSharedListPart(fileId, n, bytes) {
      const rows = await sql`update shared_lists
        set parts_stored = greatest(parts_stored, ${n}), bytes = greatest(bytes, ${bytes})
        where file_id = ${fileId} and state = 'uploading' returning 1`;
      return rows.length > 0;
    },
    async endSharedList(petitionId, state) {
      await endSharedLists(sql, sql`petition_id = ${petitionId} and state = ${state}`);
    },
    async dropSharedList(fileId) {
      await endSharedLists(sql, sql`file_id = ${fileId} and state = 'uploading'`);
    },
    async makeSharedListLive(fileId, expiresOn) {
      await sql`update shared_lists set state = 'live', expires_on = ${expiresOn} where file_id = ${fileId}`;
    },
    async extendSharedList(petitionId, today, expiresOn) {
      const rows = await sql`update shared_lists set expires_on = ${expiresOn}
        where petition_id = ${petitionId} and state = 'live' and expires_on >= ${today} returning 1`;
      return rows.length > 0;
    },
    async countSharedListDownload(fileId, today, maximum) {
      const rows = await sql`update shared_lists set downloads = downloads + 1
        where file_id = ${fileId} and state = 'live' and expires_on >= ${today} and downloads < ${maximum}
        returning 1`;
      return rows.length > 0;
    },
    async listUnsweptSharedLists(limit) {
      return sql<SharedListRow[]>`select * from shared_lists
        where state = 'dropped' or (state = 'gone' and parts_stored > 0) limit ${limit}`;
    },
    async forgetSharedListParts(fileId) {
      await sql`delete from shared_lists where file_id = ${fileId} and state = 'dropped'`;
      await sql`update shared_lists set parts_stored = 0 where file_id = ${fileId}`;
    },
  };
}
