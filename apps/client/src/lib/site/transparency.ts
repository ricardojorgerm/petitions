// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public transparency log as this device has verified it: the whole chain, read to its head and kept as an index
 * in device storage, so a later check downloads only new entries. Lookups in it live here: announced ticket and epoch
 * keys, a group's logged roots and generations, a petition's public moderation, the active floor.
 */
import {
  chainedTransparencyPayload,
  parseTransparencyPayload,
  canonicalize,
  sha256,
  fromHex,
  toHex,
  GENESIS_HASH,
  chainHash,
  LABELS,
  TICKET_KEY_BITS,
  ticketKeyBits,
  utf8,
} from "@petitions/crypto";
import { isAnonymityFloor, MAX_LOG_PAGE_SIZE } from "@petitions/core/constants";
import { KEY_PURPOSES, keyName, type KeyPurpose } from "@petitions/core/key-purposes";
import type { LoggedTransparency } from "@petitions/core/transparency";
import { get } from "./api.ts";
import { deviceTable, isNumber, isObject, isString, shaped } from "./device-tables.ts";

/**
 * What this device has verified of the public transparency log: its head, and an index of what the
 * signing pages look up in it.
 */
export interface LogIndex {
  /**
   * Hex hash of the log's first entry (seq 1), which names this log; empty while the log is empty. A
   * deployment reset or re-seeded starts another log, which gets an index of its own.
   */
  genesis: string;
  seq: number;
  /** Entries per fixed page of the log, which finds the head's page: a log is never served with another. */
  pageSize: number;
  /** Hex hash of entry `seq`; empty before the first entry. */
  entryHash: string;
  /** petitionId → its publish entry's checked fields (JCS), or "conflict" if published twice. */
  publishes: Record<string, string>;
  /**
   * Epoch timing, floor and key size from each authenticated ticket-key payload, in log order. An epoch announced
   * twice keeps both: either window can make it active, and then its conflict fails closed.
   */
  epochRules: Record<string, { issueFrom: unknown; issueUntil: unknown; floor: unknown; keyBits: unknown }[]>;
  /** `<purpose>:<epochId>` → the announced SHA-256 (hex) of the epoch's key for that purpose, or "conflict". */
  epochKeys: Record<string, string>;
  /** groupId → its newest logged root. */
  groups: Record<string, LoggedRoot>;
  /** petitionId → its public moderation decisions, in log order. */
  moderation: Record<string, LoggedModeration[]>;
  /** family → its generations opened by logged renewals, in order, and those logged closed. */
  generations: Record<string, { opened: string[]; closed: string[] }>;
}

declare const verified: unique symbol;
/**
 * The index as one decision reads it: checked to the log's head by `verifiedLog`, the only place one comes
 * from. Every lookup below takes one, so a decision reads all it needs from the same log, and nothing reads
 * an index that was not checked. The mark exists in the types only.
 */
export type VerifiedLog = LogIndex & { readonly [verified]: true };

/** A public moderation decision as the log has it: what, why and the day; never a note or a person. */
export interface LoggedModeration {
  day: string;
  action: string;
  category: string | null;
  /** Taken by an automated check, which a person then reviews. */
  automated: boolean;
}

/** A logged group root: the last change it covers and how many members it has. */
export interface LoggedRoot {
  root: string;
  lastBatch: number;
  size: number;
}

/** The log kind that announces each purpose's key, and back. */
const KEY_KINDS = new Map<string, KeyPurpose>(KEY_PURPOSES.map((purpose) => [keyName(purpose), purpose]));

/** The cache key identifies the index layout. A cache miss rebuilds the index from the start of the public log. */
export const logIndex = /* @__PURE__ */ deviceTable<LogIndex>({
  prefix: "transparency-index-14",
  sealed: false,
  decode: (stored) =>
    shaped<LogIndex>(stored, {
      genesis: isString,
      seq: isNumber,
      pageSize: isNumber,
      entryHash: isString,
      publishes: isObject,
      epochRules: isObject,
      epochKeys: isObject,
      groups: isObject,
      moderation: isObject,
      generations: isObject,
    }),
  scope: "public",
});

export const publishFields = (data: Extract<LoggedTransparency, { kind: "publish" }>["data"]) =>
  canonicalize({
    versionHash: data.versionHash,
    credentialPublicKey: data.credentialPublicKey,
    undertakingHash: data.undertakingHash,
    authorCiphertextHash: data.authorCiphertextHash,
    authorStatementHash: data.authorStatementHash,
  });

const emptyIndex = (): LogIndex => ({
  genesis: "",
  seq: 0,
  pageSize: 0,
  entryHash: "",
  publishes: {},
  epochRules: {},
  epochKeys: {},
  groups: {},
  moderation: {},
  generations: {},
});
/** A page size the site can serve a log with. */
const isPageSize = (value: number) => Number.isInteger(value) && value > 0 && value <= MAX_LOG_PAGE_SIZE;

/**
 * Brings the device's index up to the log's head, verifying the whole chain. Undefined if it does not hold.
 *
 * The index is a cache, never an authority over a different log: when its head is gone, or cannot be checked,
 * the log is read again from the start. The same first entry without the saved head in it means this log was
 * rolled back or rewritten, which is refused and the cached index kept; with it (the site changed its page size)
 * the reading goes on; another first entry means the deployment started a new log, which replaces it.
 * An empty log names no log at all (it has no first entry), so it never replaces a verified one.
 */
export async function verifiedLog(): Promise<VerifiedLog | undefined> {
  const cached = await logIndex.get().catch(() => undefined);
  if (cached?.genesis) {
    const index =
      (isPageSize(cached.pageSize) && (await readLog(structuredClone(cached)))) ||
      (await readLog(emptyIndex(), cached));
    return index?.genesis ? persistLogIndex(index) : undefined;
  }
  const index = await readLog(emptyIndex());
  return index && persistLogIndex(index);
}

/**
 * The verified log, read once more when this copy does not hold the petition's publication (it may be older than it).
 */
export async function verifiedLogContaining(petitionId: string): Promise<VerifiedLog | undefined> {
  const log = await verifiedLog();
  return !log || log.publishes[petitionId] !== undefined ? log : verifiedLog();
}

/**
 * Keeps `index` unless the device holds a newer head of the same log: another tab may have read further and
 * saved first, and its head is the one a later rollback is checked against.
 */
async function persistLogIndex(index: LogIndex): Promise<VerifiedLog> {
  await logIndex
    .update("", (stored) => (stored?.genesis === index.genesis && stored.seq > index.seq ? stored : index))
    .catch(() => undefined);
  return index as VerifiedLog;
}

/**
 * Reads the log from the fixed page holding `index`'s head (which must still be there, unchanged) to its
 * end, adding what it finds.
 */
async function readLog(index: LogIndex, saved?: LogIndex): Promise<LogIndex | undefined> {
  let previous: Uint8Array = GENESIS_HASH;
  let page = index.seq > 0 ? Math.floor((index.seq - 1) / index.pageSize) : 0;
  let recheck = index.seq > 0;
  for (;;) {
    const response = await get<{
      pageSize: number;
      entries: {
        seq: number;
        day: string;
        kind: string;
        petitionId: string | null;
        payload: string;
        entryHash: string;
      }[];
      next: number | null;
    }>(`/api/transparency?page=${page}`, true);
    // The head's page is found by the page size: one no log has, or another than this log had, is refused.
    if (!isPageSize(response.pageSize) || (index.seq > 0 && response.pageSize !== index.pageSize)) return undefined;
    index.pageSize = response.pageSize;
    for (const entry of response.entries) {
      // Earlier entries of the head's page were verified before.
      if (recheck && entry.seq < index.seq) continue;
      if (recheck) {
        if (entry.seq !== index.seq || entry.entryHash !== index.entryHash) return undefined;
        recheck = false;
        previous = fromHex(entry.entryHash);
        continue;
      }
      if (
        entry.seq !== index.seq + 1 ||
        toHex(await chainHash(LABELS.transparencyLog, previous, utf8(entry.payload))) !== entry.entryHash
      )
        return undefined;
      // A payload this code cannot read as an entry, or of a kind it does not know, still chains and adds nothing.
      // One it can read must say what its outer row says.
      if (parseTransparencyPayload(entry.payload)) {
        const body = chainedTransparencyPayload(entry);
        if (!body) return undefined;
        addToIndex(index, body as LoggedTransparency);
      }
      if (entry.seq === 1) index.genesis = entry.entryHash;
      previous = fromHex(entry.entryHash);
      index.seq = entry.seq;
      index.entryHash = entry.entryHash;
      if (entry.seq === saved?.seq && entry.entryHash === saved.entryHash) saved = undefined;
    }
    if (recheck) return undefined; // the cached head is gone: the log was rolled back
    if (response.next === null) break;
    if (!response.entries.length || response.next !== page + 1) return undefined;
    page = response.next;
  }
  // Read from the start: the same log must still hold the head this device saved.
  return saved?.genesis === index.genesis ? undefined : index;
}

/** `record[key]` when `key` is the record's own: an id the log names "constructor" is not the object's method. */
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** The family's generations, started empty the first time it is named. */
function generationsOf(index: LogIndex, family: string) {
  return (index.generations[family] = own(index.generations, family) ?? { opened: [], closed: [] });
}

/** What one verified entry adds to the index. */
function addToIndex(index: LogIndex, body: LoggedTransparency): void {
  const { petitionId } = body;
  switch (body.kind) {
    case "publish":
      if (petitionId !== null)
        index.publishes[petitionId] = own(index.publishes, petitionId) ? "conflict" : publishFields(body.data);
      return;
    case "ticket-key":
    case "admission-key":
    case "guest-key":
    case "guest-withdrawal-key": {
      const { epochId, publicKeyHash } = body.data;
      if (typeof epochId !== "string" || typeof publicKeyHash !== "string") return;
      const name = `${KEY_KINDS.get(body.kind)!}:${epochId}`;
      index.epochKeys[name] = own(index.epochKeys, name) ? "conflict" : publicKeyHash;
      if (body.kind === "ticket-key") {
        const protocol = body.data.protocol as Record<string, unknown> | null | undefined;
        index.epochRules[epochId] = [
          ...(own(index.epochRules, epochId) ?? []),
          {
            issueFrom: body.data.issueFrom,
            issueUntil: body.data.issueUntil,
            floor: protocol?.["anonymityFloor"],
            keyBits: protocol?.["ticketKeyBits"],
          },
        ];
      }
      return;
    }
    case "moderation":
      if (petitionId !== null)
        index.moderation[petitionId] = [
          ...(own(index.moderation, petitionId) ?? []),
          {
            day: body.day,
            action: String(body.data.action),
            category: typeof body.data.category === "string" ? body.data.category : null,
            automated: body.data.automated === true,
          },
        ];
      return;
    case "group-renewal": {
      const { family, opened } = body.data;
      if (typeof family !== "string" || typeof opened !== "string") return;
      const generations = generationsOf(index, family);
      generations.opened = [...generations.opened, opened];
      return;
    }
    case "group-closed": {
      const { family, groupId } = body.data;
      if (typeof family !== "string" || typeof groupId !== "string") return;
      const generations = generationsOf(index, family);
      generations.closed = [...generations.closed, groupId];
      return;
    }
    case "group-roots": {
      const { groupId, finalRoot, lastBatch, size } = body.data;
      if (typeof groupId !== "string" || typeof finalRoot !== "string") return;
      if (typeof lastBatch !== "number" || typeof size !== "number") return;
      index.groups[groupId] = { root: finalRoot, lastBatch, size };
      return;
    }
  }
}

/**
 * The single epoch issuing on this device's clock, with its window and floor as the checked log announces
 * them. Missing, ambiguous or conflicting announcements of the active epoch fail closed; a conflict in an
 * epoch long over does not stop the active one being read now. A conflicting announcement whose window
 * reaches now makes two epochs active, which fails closed too.
 */
export function loggedActiveEpoch(log: VerifiedLog, now = new Date()) {
  const active = Object.entries(log.epochRules).filter(([, rules]) =>
    rules.some(
      (rule) =>
        typeof rule.issueFrom === "string" &&
        typeof rule.issueUntil === "string" &&
        Date.parse(rule.issueFrom) <= now.getTime() &&
        now.getTime() < Date.parse(rule.issueUntil),
    ),
  );
  if (active.length !== 1) return undefined;
  const [epochId, rules] = active[0]!;
  if (rules.length !== 1 || log.epochKeys[`ticket:${epochId}`] === "conflict") return undefined;
  return { epochId, ...rules[0]! };
}

/** The anonymity floor that epoch announces, if it is a valid one. Never fall back to page/API parameters. */
export function loggedAnonymityFloor(log: VerifiedLog, now?: Date): number | undefined {
  const floor = loggedActiveEpoch(log, now)?.floor;
  return isAnonymityFloor(floor) ? floor : undefined;
}

/**
 * Whether this is the key announced, once, for `purpose` in its epoch, of the size the epoch announces once and
 * the protocol allows: an unannounced key could single out a browser and tie its ticket to its use. Without a
 * verified log, none is.
 */
export async function epochKeyLogged(
  log: VerifiedLog | undefined,
  purpose: KeyPurpose,
  epochId: string,
  publicKeySpki: Uint8Array,
): Promise<boolean> {
  const rules = log && own(log.epochRules, epochId);
  const keyBits = rules?.length === 1 ? rules[0]!.keyBits : undefined;
  return (
    log?.epochKeys[`${purpose}:${epochId}`] === toHex(await sha256(publicKeySpki)) &&
    typeof keyBits === "number" &&
    TICKET_KEY_BITS.includes(keyBits) &&
    (await ticketKeyBits(publicKeySpki)) === keyBits
  );
}

/**
 * The open generations of a group family, newest first, from the verified log: the first
 * generation is the family itself, each logged renewal opens the next, and a logged closing ends one. The
 * site cannot steer one device to a generation of its own: only logged ones are used. Without a log, the
 * family alone (its group checks then fail on their own).
 */
export function openGenerations(log: VerifiedLog | undefined, family: string): string[] {
  const generations = log?.generations[family];
  if (!generations) return [family];
  return [family, ...generations.opened].filter((groupId) => !generations.closed.includes(groupId)).reverse();
}
