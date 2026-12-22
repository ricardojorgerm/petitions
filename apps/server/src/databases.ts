// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Whether the public reader is main's standby. It imports no route, view or plugin, so it does not load the server. */
import type { Sql } from "@petitions/adapter-postgres";

export async function databaseIdentity(connection: Sql): Promise<{ cluster: string; database: string }> {
  const [row] = await connection<{ cluster: string; database: string }[]>`
    select system_identifier::text as cluster, current_database() as database from pg_control_system()
  `;
  if (!row) throw new Error("cannot inspect database identity");
  return row;
}

/** Warns, never refuses, when the public reader is not a standby of main: it could then serve other data. */
export async function warnUnlessStandbyOfMain(main: Sql, reader: Sql): Promise<void> {
  const [{ cluster }, [replica]] = await Promise.all([
    databaseIdentity(main),
    reader<{ cluster: string; standby: boolean }[]>`
      select system_identifier::text as cluster, pg_is_in_recovery() as standby from pg_control_system()`,
  ]);
  if (!replica?.standby || replica.cluster !== cluster)
    console.warn("PUBLIC_DATABASE_URL is not a standby of main: public pages may not show what main committed");
}
