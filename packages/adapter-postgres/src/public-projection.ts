// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public projection: views of the public tables' published columns in the public read schema
 * (public-schema.ts), the published copy of `groups` there, read-only public storage over them and the
 * public clock.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Busy, type Clock, type Storage } from "@petitions/core";
import { inDatabaseTurn, type Sql, type SqlQueries } from "./connection.ts";
import { createReadOnlyStorage } from "./storage.ts";
import { publishedColumns, VIEWED_TABLES } from "./published-columns.ts";
import { publicSchema, quoteIdentifier } from "./public-schema.ts";
import { lock } from "./locks.ts";

/**
 * The publication marker, one row: the public cutoff, the slot length it was computed with, how far intake is
 * certified complete, and the anonymity floor the publication ran with (null until the first one records it).
 */
export interface PublicationMarker {
  cutoff: Date;
  slotMinutes: number;
  intakeReplayFloor: Date | null;
  anonymityFloor: number | null;
}

/** A publication main has committed, or a cutoff it deferred to: what the public clock follows. */
export type ObservedPublication = Pick<PublicationMarker, "cutoff" | "slotMinutes" | "anonymityFloor">;

/** What the publisher needs of the projection, and nothing more. */
export interface PublicationSink {
  /** Brings the published copy of `groups` up to date, inside the publication's own transaction. */
  refreshPublishedGroups(sql: SqlQueries): Promise<void>;
  /**
   * Records a cutoff once main has committed it: the public clock, slot length and floor outside a read
   * snapshot. One older than what was recorded changes nothing.
   */
  observePublication(observed: ObservedPublication): void;
}

/** The projection: public reads of what main has published, and the sink its publisher writes through. */
export interface PublicProjection extends PublicationSink {
  /** Read-only storage over the public read schema; it reads only inside `readSnapshot`. */
  publicStorage: Storage;
  /** The cutoff the current read snapshot sees, or the last one recorded outside a snapshot. */
  publicClock: Clock;
  publicSlotMinutes(): number;
  /** The floor recorded with the cutoff a read sees; undefined until a publication has recorded one. */
  publicAnonymityFloor(): number | undefined;
  /** Runs `work` in one read-only, repeatable-read transaction. Refuses excess or cancelled queued reads with `Busy`. */
  readSnapshot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Whether the snapshot's counts may still grow: its cutoff is past what intake has certified complete. */
  provisionalCounts(): boolean;
  /** How far the snapshot's intake is certified complete, as an ISO time. */
  completeThrough(): string | undefined;
}

/** What a read snapshot holds while its work runs: its transaction and the publication marker it read. */
interface PublicSnapshot {
  sql: SqlQueries;
  cutoff: Date;
  slotMinutes: number;
  completeThrough: Date | null;
  anonymityFloor: number | null;
}

/** The read snapshot the current work runs in, if any. */
type PublicSnapshotScope = AsyncLocalStorage<PublicSnapshot>;

/**
 * Public reads: the tagged template and sql(...) calls, run in the current read snapshot, whose search path finds the
 * public views under the live tables' names. It has none of a pool's methods (begin, reserve, unsafe…) and runs only
 * inside a read-only snapshot: the database refuses a write through it, and a read outside a snapshot is refused here.
 */
function createSnapshotQueryRunner(base: Sql, snapshotScope: PublicSnapshotScope): SqlQueries {
  const proxy = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!Array.isArray(strings) || !("raw" in strings)) return Reflect.apply(base, undefined, [strings, ...values]);
    const scope = snapshotScope.getStore();
    if (!scope) throw new Error("public storage reads only inside a read snapshot");
    return scope.sql(strings, ...(values as never[]));
  }) as unknown as SqlQueries;
  return proxy;
}

/** Creates the public views, then serves reads through them. */
export async function createPublicProjection(main: Sql, publicRead: Sql): Promise<PublicProjection> {
  // Each projection's own: a second projection in the process never reads inside this one's snapshot.
  const snapshotScope: PublicSnapshotScope = new AsyncLocalStorage();
  // Public read services may not accidentally open a writer transaction.
  const publicStorage = createReadOnlyStorage(createSnapshotQueryRunner(publicRead, snapshotScope));
  // What this process last published (or deferred to): the public clock outside a read snapshot.
  let lastObservedPublication: ObservedPublication = { cutoff: new Date(0), slotMinutes: 15, anonymityFloor: null };
  const observePublication = (observed: ObservedPublication) => {
    const { cutoff, slotMinutes, anonymityFloor } = observed;
    if (cutoff.getTime() >= lastObservedPublication.cutoff.getTime())
      lastObservedPublication = { cutoff, slotMinutes, anonymityFloor };
  };
  const publicSlotMinutes = () => snapshotScope.getStore()?.slotMinutes ?? lastObservedPublication.slotMinutes;
  const publicAnonymityFloor = () => {
    const scope = snapshotScope.getStore();
    return (scope ? scope.anonymityFloor : lastObservedPublication.anonymityFloor) ?? undefined;
  };
  const publicClock = { now: () => new Date(snapshotScope.getStore()?.cutoff ?? lastObservedPublication.cutoff) };
  // Every public table but `groups` is a view of the live one, so a hidden or erased petition reads so at once.
  // `groups` keeps a published copy that changes when its slot closes. A column neither published nor withheld refuses.
  const schema = await publicSchema(main);
  const groups = await publishedColumns(main, "groups");
  // The role public reads connect as: asked of the connection itself, so a pooler's own user name is not taken for it.
  const [reader] = await publicRead<{ role: string }[]>`select current_user as role`;
  await main.begin(async (tx) => {
    await lock(tx, "public-views");
    for (const table of VIEWED_TABLES) {
      const { columns, values, where } = await publishedColumns(tx, table);
      const view = schema.read(table);
      const definition = `select ${values.map((value, index) => `${value} as ${columns[index]}`).join(", ")} from ${schema.liveTable(table)}${where}`;
      // Replacing a view waits for every public read of it, and holds up the reads queued behind: only on a change.
      const [current] = await tx<{ definition: string | null }[]>`
        select obj_description(to_regclass(${view}), 'pg_class') as definition`;
      if (current?.definition === definition) continue;
      await tx.unsafe(`create or replace view ${view} as ${definition}`);
      await tx.unsafe(`comment on view ${view} is '${definition.replaceAll("'", "''")}'`);
    }
    // A dedicated read-only role reads the views whenever it was granted, before they existed or after.
    const [ungranted] = await tx`select 1 from pg_class
      where relnamespace = ${schema.public}::regnamespace and relkind in ('r', 'v')
        and not has_table_privilege(${reader!.role}, oid, 'select')`;
    if (ungranted)
      await tx.unsafe(
        `grant select on all tables in schema ${quoteIdentifier(schema.public)} to ${quoteIdentifier(reader!.role)}`,
      );
  });

  // A public read finds the public schema first, then the live one: main's, which a replica shares. Not the
  // reader's own default, which a dedicated read-only role may set to another schema.
  const { searchPath } = schema;
  function readSnapshot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return inDatabaseTurn(
      publicRead,
      async () => {
        return (await publicRead.begin("isolation level repeatable read read only", async (tx) => {
          // Other pool users can still have kept this transaction waiting inside the driver.
          if (signal?.aborted) throw new Busy();
          await tx`select set_config('search_path', ${searchPath}, true)`;
          const [state] = await tx<
            { cutoff: Date; slotMinutes: number; completeThrough: Date | null; anonymityFloor: number | null }[]
          >`select cutoff, slot_minutes, intake_replay_floor as complete_through, anonymity_floor
          from publication_state where singleton`;
          if (!state) throw new Error("missing publication marker");
          return snapshotScope.run({ sql: tx, ...state }, work);
        })) as T;
      },
      signal,
    );
  }
  const changed = groups.columns.filter((column) => column !== '"id"');
  async function refreshPublishedGroups(sql: SqlQueries) {
    const copy = schema.read("groups");
    await sql.unsafe(`delete from ${copy} p where not exists(select 1 from groups s where s.id=p.id)`);
    await sql.unsafe(
      `insert into ${copy} as p (${groups.columns.join(",")}) select ${groups.values.join(",")} from groups s on conflict (id) do update set ${changed.map((column) => `${column}=excluded.${column}`).join(",")} where row(${changed.map((column) => `p.${column}`).join(",")}) is distinct from row(${changed.map((column) => `excluded.${column}`).join(",")})`,
    );
  }
  return {
    publicStorage,
    publicClock,
    publicSlotMinutes,
    publicAnonymityFloor,
    readSnapshot,
    refreshPublishedGroups,
    observePublication,
    provisionalCounts: () => {
      const state = snapshotScope.getStore();
      return Boolean(state?.completeThrough && state.cutoff > state.completeThrough);
    },
    completeThrough: () => snapshotScope.getStore()?.completeThrough?.toISOString(),
  };
}
