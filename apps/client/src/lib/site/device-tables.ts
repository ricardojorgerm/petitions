// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The tables of device storage: each kind of record the browser keeps is one table, declared by the module that owns
 * it (key prefix, sealing, decoding check, expiry, lock, ownership). Declaring a table only builds it: a page that
 * sweeps or forgets an account registers every table with `useTables`.
 */
import { isObject } from "@petitions/crypto";
import { isString } from "../../protocol/decode.ts";
import { exclusive } from "./locks.ts";
import { deleteRecords, getRecord, getRecords, HOLDING_KEY, putRecord, seal, unseal } from "./device-store.ts";

/**
 * account: one account's, erased when the account is forgotten on this device; device: this browser's own, kept
 * for no account; public: a copy of public data.
 */
export type DeviceScope = "account" | "device" | "public";

/** An account being forgotten on this device, with what this device knows of it. */
export interface ForgottenAccount {
  accountId: string;
  identitySecret?: string;
  /** The account's master key, when it is unlocked: some records are told apart only under it. */
  amk?: Uint8Array;
}

/** A record of some table, to delete with others in one transaction. */
export interface DeviceRecord {
  table: Pick<DeviceTable<unknown>, "key">;
  id: string;
}

export interface DeviceTableSpec<T> {
  /** Every key of the table starts with it, and no other table's key does. A table of one record is its key. */
  prefix: string;
  /** Stored sealed under the holding key, or as it is. */
  sealed: boolean;
  /** The stored value as the table's type, or undefined when it does not have its shape: it then reads as absent. */
  decode: (stored: unknown) => T | undefined;
  scope: DeviceScope;
  /**
   * When a record goes by itself: from then on it reads as absent, and the sweep deletes it, and also any record of
   * the table that no longer decodes, which has no expiry to keep it. Undefined: this one does not expire.
   */
  expiresAt?: (value: T) => number | undefined;
  /**
   * A record holding entries of their own ages: the record without its expired entries (undefined when none is left).
   */
  prune?: (value: T, now: number) => T | undefined;
  /**
   * The Web Lock every read-modify-write of the table's records takes (`update`, the sweep, forgetting), shared
   * with the writers that change several records at once under it; such a writer uses `put` and `delete` inside
   * it, never `update`. Without one, `update` takes a lock of the record's own.
   */
  lock?: string;
  /**
   * For scope "account": whether a record is the account's. Without it, a record is the account's when its id
   * is the account id or starts with it and a colon.
   */
  ownedBy?: (value: T, account: ForgottenAccount) => boolean | Promise<boolean>;
  /** Records of other tables that go with this one when its account is forgotten (those only it names). */
  alsoForget?: (record: { id: string; value: T }, account: ForgottenAccount) => Promise<DeviceRecord[]>;
}

export interface DeviceTable<T> {
  readonly prefix: string;
  readonly scope: DeviceScope;
  /** The record's key in the store. A table of one record uses the empty id. */
  key(id?: string): string;
  /** The record, or undefined when there is none, it does not decode or it has expired. */
  get(id?: string): Promise<T | undefined>;
  /** The records whose id starts with `within`, those that decode and have not expired, in key order. */
  list(within?: string): Promise<{ id: string; value: T }[]>;
  /** Every record whose id starts with `within`, expired or not, with undefined for one that does not decode. */
  listAll(within?: string): Promise<{ id: string; value: T | undefined }[]>;
  put(id: string, value: T): Promise<void>;
  delete(id?: string): Promise<void>;
  /** Deletes all of them in one transaction, or none. */
  deleteMany(ids: readonly string[]): Promise<void>;
  /**
   * Under the table's lock: a fresh reading (as `get` reads it), `change`, and its result written (undefined deletes
   * the record; the very value it was given writes nothing). Returns what the record now holds.
   */
  update(
    id: string,
    change: (current: T | undefined) => T | undefined | Promise<T | undefined>,
  ): Promise<T | undefined>;
}

/** A declared table as the sweep and forgetting see it: its declaration, and every record, readable or not. */
interface Declared<T> {
  spec: DeviceTableSpec<T>;
  table: DeviceTable<T>;
}
/** Each declared table, handed to a function that works with any table's type. */
type Registered = <R>(use: <T>(declared: Declared<T>) => R) => R;
/** A table as `deviceTable` builds it: with its declaration, for `useTables`. */
type Opened<T> = DeviceTable<T> & { readonly open: Registered };
let registered: readonly Opened<unknown>[] = [];

const hasExpired = <T>(spec: DeviceTableSpec<T>, value: T, now = Date.now()) =>
  (spec.expiresAt?.(value) ?? Infinity) <= now;

/** Declares a table and registers nothing: a call is marked pure, so a bundle drops the tables it does not use. */
export function deviceTable<T>(spec: DeviceTableSpec<T>): DeviceTable<T> {
  const { prefix } = spec;
  const key = (id = "") => `${prefix}${id}`;
  const open = async (stored: unknown, at: string): Promise<T | undefined> => {
    if (stored === undefined) return undefined;
    const plain = spec.sealed ? await unseal(at, stored) : stored;
    return plain === undefined ? undefined : spec.decode(plain);
  };
  const live = (value: T | undefined) => (value === undefined || hasExpired(spec, value) ? undefined : value);
  /** Every stored record, with undefined for one that does not decode. */
  const entries = async (within = "") => {
    const output: { id: string; value: T | undefined }[] = [];
    for (const record of await getRecords(key(within)))
      output.push({ id: record.key.slice(prefix.length), value: await open(record.value, record.key) });
    return output;
  };
  const put = async (id: string, value: T) => putRecord(key(id), spec.sealed ? await seal(key(id), value) : value);

  const table: Opened<T> = {
    open: (use) => use(declared),
    prefix,
    scope: spec.scope,
    key,
    get: async (id = "") => live(await open(await getRecord(key(id)), key(id))),
    list: async (within = "") =>
      (await entries(within)).filter((entry): entry is { id: string; value: T } => live(entry.value) !== undefined),
    listAll: entries,
    put,
    delete: (id = "") => deleteRecords([key(id)]),
    deleteMany: (ids) => deleteRecords(ids.map(key)),
    update: (id, change) =>
      exclusive(spec.lock ?? `petitions-device:${key(id)}`, async () => {
        const stored = await getRecord(key(id));
        const current = live(await open(stored, key(id)));
        const next = await change(current);
        if (next === undefined) {
          if (stored !== undefined) await deleteRecords([key(id)]);
        } else if (next !== current) await put(id, next);
        return next;
      }),
  };

  const declared: Declared<T> = { spec, table };
  return table;
}

/** Deletes what has expired in one table, and what no longer reads as its type when it expires at all. */
async function sweepTable<T>({ spec, table }: Declared<T>, now: number): Promise<void> {
  const { expiresAt, prune } = spec;
  if (!expiresAt && !prune) return;
  /** Expired, or no longer readable as the table's type. */
  const gone = (value: T | undefined) => value === undefined || hasExpired(spec, value, now);
  // Listed without the lock, so only looked at here: what is written comes from a reading under it, or a change
  // made in between would be lost.
  for (const { id, value } of await table.listAll()) {
    if (gone(value)) await table.update(id, (current) => (gone(current) ? undefined : current));
    else if (prune && prune(value!, now) !== value)
      await table.update(id, (current) => (gone(current) ? undefined : prune(current!, now)));
  }
}

/**
 * Deletes the account's records of one table, with what they alone name. A table with a lock of its own goes in
 * one transaction under that lock; in one without, each record goes under the record's own lock, as `update`
 * takes it, so a write another tab is making to it cannot put it back.
 */
async function forgetInTable<T>({ spec, table }: Declared<T>, account: ForgottenAccount): Promise<void> {
  if (spec.scope !== "account") return;
  const owned = async (id: string, value: T | undefined) =>
    spec.ownedBy
      ? value !== undefined && (await spec.ownedBy(value, account))
      : id === account.accountId || id.startsWith(`${account.accountId}:`);
  const also = async (id: string, value: T | undefined) =>
    value !== undefined && spec.alsoForget ? spec.alsoForget({ id, value }, account) : [];
  if (spec.lock)
    return exclusive(spec.lock, async () => {
      const doomed: DeviceRecord[] = [];
      for (const { id, value } of await table.listAll())
        if (await owned(id, value)) doomed.push({ table, id }, ...(await also(id, value)));
      await deleteTogether(doomed);
    });
  for (const { id, value } of await table.listAll()) {
    if (!(await owned(id, value))) continue;
    const named = await also(id, value);
    await table.update(id, () => undefined);
    await deleteTogether(named);
  }
}

/** Deletes records of several tables in one transaction: all of them go, or none. */
export const deleteTogether = (records: readonly DeviceRecord[]): Promise<void> =>
  deleteRecords(records.map((record) => record.table.key(record.id)));

/** Deletes what has expired in every table, and what no longer reads as its table's type in an expiring one. */
export async function sweepDeviceTables(now = Date.now()): Promise<void> {
  for (const { open } of [...registered]) await open((declared) => sweepTable(declared, now));
}

/** Deletes every record of `account` in every table, with the records only they name. */
export async function forgetAccountRecords(account: ForgottenAccount): Promise<void> {
  for (const { open } of [...registered]) await open((declared) => forgetInTable(declared, account));
}

/**
 * For a page that sweeps or forgets: registers exactly these tables for the sweep and for forgetting an account,
 * refusing two whose keys could share a prefix, or one that could share the holding key's.
 */
export function useTables(...tables: readonly DeviceTable<unknown>[]): void {
  const opened = tables as readonly Opened<unknown>[];
  opened.forEach(({ prefix }, index) => {
    for (const other of [HOLDING_KEY, ...opened.slice(0, index).map((table) => table.prefix)])
      if (other.startsWith(prefix) || prefix.startsWith(other))
        throw new Error(`device table "${prefix}" overlaps "${other}"`);
  });
  registered = opened;
}

/** When a stored day ("YYYY-MM-DD") starts, in milliseconds: NaN for anything else, never a throw. */
export const dayStartMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/* The checks `shaped` takes, each its own name, so a page's bundle carries them short. */
type Check = (value: unknown) => boolean;
export { isObject, isString };
export const isNumber: Check = (value) => typeof value === "number";
export const isBoolean: Check = (value) => typeof value === "boolean";
export const isArray: Check = (value) => Array.isArray(value);
export const isBytes: Check = (value) => value instanceof Uint8Array;
export const isAny: Check = () => true;
export const isLiteral =
  (expected: unknown): Check =>
  (value) =>
    value === expected;
export const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
export const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

/** `value` as a `T` when it is an object and each of `T`'s fields passes its check, else undefined. */
export function shaped<T extends object>(value: unknown, fields: { [K in keyof T]-?: Check }): T | undefined {
  if (!isObject(value)) return undefined;
  for (const [name, check] of Object.entries<Check>(fields)) if (!check(value[name])) return undefined;
  return value as T;
}

/** Checks each field against the variant named by `kind` and rejects unknown kinds. */
export function shapedByKind<T extends { kind: string }>(
  value: unknown,
  kinds: { [K in T["kind"]]: { [F in Exclude<keyof Extract<T, { kind: K }>, "kind">]-?: Check } },
): T | undefined {
  const kind = isObject(value) ? value["kind"] : undefined;
  if (typeof kind !== "string" || !Object.hasOwn(kinds, kind)) return undefined;
  return shaped<T>(value, kinds[kind as T["kind"]] as never);
}
