// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Monitor checks, run by an independent party against a live site: served bundles match their SRI hashes, the
 * transparency and submissions logs are hash chains that only grow, every key and group root served was announced in
 * the log, and every publish entry carries a valid author passkey signature. A new transparency log is accepted only
 * when its first entry says the log this monitor checked was retired unchanged and names an entry of it at or after
 * the last head seen; that restart is an alert.
 */
import { createHash } from "node:crypto";
import type { Day } from "@petitions/core";
import { BUNDLE_NAMES } from "@petitions/core/bundles";
import { isAnonymityFloor, MINUTE } from "@petitions/core/constants";
import { compareSlots, DEFAULT_SLOT_MINUTES, effectiveSlotMinutes, slotEnd, type Slot } from "@petitions/core/dates";
import { KEY_PURPOSES, keyName } from "@petitions/core/key-purposes";
import { documentMatchesPublication, groupFill, MEMBERS_GROUP, readCompleteness } from "@petitions/core/public-rules";
import { issuesAt, sameIssuingWindow, type LoggedTransparency } from "@petitions/core/transparency";
import { NO_MODERATION, nextModeration, type ModerationAction, type ModerationState } from "@petitions/core/visibility";
import {
  readTransparencyEntry,
  GENESIS_HASH,
  LABELS,
  chainHash,
  fromHex,
  verifyPublishEvidence,
  sha256,
  toHex,
  utf8,
  fromBase64Url,
  createRecordedPasskeyVerifier,
  canonicalBytes,
  labelledHash,
} from "@petitions/crypto";
import { buildGroup, treeRoot } from "@petitions/crypto/semaphore-identity";
import { MAX_FILE_BYTES, readBody, readDocument, readJson, readWholeLog, request } from "./read.ts";
import type { Finding, MonitorOptions, MonitorState } from "./run.ts";

export { readBody, readWholeLog } from "./read.ts";
export { mergeCheckpoint, stateToKeep } from "./checkpoint.ts";
export type { Finding, MonitorOptions, MonitorState } from "./run.ts";

interface TransparencyEntry {
  seq: number;
  day: string;
  kind: string;
  petitionId: string | null;
  payload: string;
  entryHash: string;
}

/** What every check is given: the options, the state the last passing run kept, the clock, and a JSON reader. */
interface CheckRun {
  options: MonitorOptions;
  previous: MonitorState;
  now: Date;
  get<T>(path: string, init?: RequestInit): Promise<T>;
}

/**
 * A transparency entry as it chains: its kind, petition, day and values are read from the payload, never the
 * outer row. Each value is checked where it is used (`LoggedTransparency`).
 */
type LoggedEntry = Pick<TransparencyEntry, "seq"> & LoggedTransparency;

/** The entries of one kind, typed as that kind. */
const entriesOf = <K extends LoggedEntry["kind"]>(payloads: readonly LoggedEntry[], kind: K) =>
  payloads.filter((entry): entry is Extract<LoggedEntry, { kind: K }> => entry.kind === kind);

/** Findings in the order a check notes them. */
function recorder(): {
  findings: Finding[];
  note(check: string, ok: boolean, detail: string): void;
  warn(check: string, detail: string): void;
  alert(check: string, detail: string): void;
} {
  const findings: Finding[] = [];
  return {
    findings,
    note: (check, ok, detail) => void findings.push({ check, ok, detail }),
    warn: (check, detail) => void findings.push({ check, ok: true, warning: true, detail }),
    alert: (check, detail) => void findings.push({ check, ok: true, alert: true, detail }),
  };
}

/**
 * Every check against the live site, with the state to keep for the next run; a check that fails to run is a failed
 * finding, not a thrown error.
 */
export async function runChecks(
  options: MonitorOptions,
  previous: MonitorState,
): Promise<{ findings: Finding[]; state: MonitorState }> {
  const get = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await request(options, path, init);
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return (await readJson(response)) as T;
  };
  const now = new Date();
  const run: CheckRun = { options, previous, now, get };
  const findings: Finding[] = [];
  /** A check's own result, or, when an error stopped it, that failure: the run goes on and leaves its evidence. */
  const guarded = async <T extends { findings: Finding[] }>(check: string, work: Promise<T>) => {
    const outcome = await work.then(
      (result) => ({ ...result, stopped: false as const }),
      (error: unknown) => ({
        stopped: true as const,
        findings: [{ check, ok: false, detail: `stopped: ${error instanceof Error ? error.message : String(error)}` }],
      }),
    );
    findings.push(...outcome.findings);
    return outcome;
  };
  if (options.checkIntake) findings.push(...(await checkIntake(run)));
  await guarded("bundles", checkBundles(run));
  const transparency = await guarded("transparency chain", checkTransparencyLog(run));
  if (transparency.stopped) return { findings, state: previous };
  const { entries, heads, payloads, generation } = transparency;
  await guarded("keys", checkKeys(run, payloads));
  const groups = await guarded("groups", checkGroups(run, payloads));
  const publications = await guarded("publications", checkPublications(run, payloads));

  const lastEntry = entries.at(-1);
  const transparencyHead = lastEntry ? { seq: lastEntry.seq, entryHash: lastEntry.entryHash } : null;
  return {
    findings,
    state: {
      ...(generation && { generation }),
      transparencyHead,
      submissionHeads: publications.stopped ? previous.submissionHeads : publications.submissionHeads,
      unlogged: groups.stopped ? (previous.unlogged ?? {}) : groups.unlogged,
      transparencyHistory: [...heads, ...(transparencyHead ? [transparencyHead] : [])]
        .filter((head, index, all) => all.findIndex((other) => other.seq === head.seq) === index)
        .slice(-HISTORY_LENGTH),
    },
  };
}

/** Scratch intake and the public clock, checked when the operator asks for them (`--intake`). */
async function checkIntake({ options, now }: CheckRun): Promise<Finding[]> {
  const { findings, note, warn } = recorder();
  try {
    const response = await request(options, "/readyz/intake", { signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    note("scratch intake", response.status === 200, `HTTP ${response.status}`);
  } catch {
    note("scratch intake", false, "readiness probe unavailable");
  }
  try {
    const response = await request(options, "/api/clock", { signal: AbortSignal.timeout(5_000) });
    const { status, through } = readCompleteness(response.headers);
    const clock = response.ok ? await readJson(response).catch(() => undefined) : await response.body?.cancel();
    if (response.ok) note("clock fresh", ...clockIsFresh(clock, now));
    if (!response.ok) note("publication completeness", false, `HTTP ${response.status}`);
    // The usual state of a site that lets publication wait (`intake.maxDeferredSlots` above 0): said, not failed.
    else if (status === "provisional")
      warn("publication completeness", through ? `provisional, complete through ${through}` : "provisional");
    else if (status === "complete") note("publication completeness", true, `complete through ${through}`);
    else note("publication completeness", false, "no valid complete-through time");
  } catch {
    note("publication completeness", false, "clock unavailable");
  }
  return findings;
}

/** Every bundle the build makes is served, and matches its SRI hash and, when given, the published build's. */
async function checkBundles({ options, get }: CheckRun): Promise<{ findings: Finding[] }> {
  const { findings, note } = recorder();
  const manifest = await get<{ entries: Record<string, { file: string; integrity: string }> }>(
    "/static/build/manifest.json",
  ).catch(() => undefined);
  if (!manifest) note("bundles", false, "manifest.json is not served");
  for (const name of new Set([...BUNDLE_NAMES, ...Object.keys(options.expectedBundles ?? {})])) {
    if (!manifest?.entries?.[name]) note(`bundle ${name}`, false, "required bundle missing from manifest");
  }
  // Without independent hashes the manifest detects damage but cannot rule out replacement by the server.
  if (!options.expectedBundles)
    note("bundles published hash", true, "not compared: no published build's hashes were given (--expected)");
  for (const [name, entry] of Object.entries(manifest?.entries ?? {})) {
    const response = await request(options, `/static/build/${entry.file}`);
    const integrity = `sha384-${createHash("sha384")
      .update(await readBody(response, MAX_FILE_BYTES))
      .digest("base64")}`;
    note(
      `bundle ${name}`,
      response.ok && integrity === entry.integrity,
      integrity === entry.integrity ? "matches its SRI hash" : "served file differs from manifest",
    );
    const expected = options.expectedBundles?.[name];
    if (expected)
      note(
        `bundle ${name} published hash`,
        expected === integrity,
        expected === integrity ? "matches the published build" : "differs from the published build",
      );
  }
  return { findings };
}

/**
 * The first entry of a log under `label` that is not numbered in turn or does not chain, from the genesis hash,
 * the bytes `chained` gives for it onto the entry before it, if any.
 */
async function chainBreak<T extends { seq: number; entryHash: string }>(
  label: string,
  entries: readonly T[],
  chained: (entry: T) => Uint8Array,
): Promise<T | undefined> {
  let previousHash: Uint8Array = GENESIS_HASH;
  for (const [index, entry] of entries.entries()) {
    const expected = toHex(await chainHash(label, previousHash, chained(entry)));
    if (entry.seq !== index + 1 || expected !== entry.entryHash) return entry;
    previousHash = fromHex(entry.entryHash);
  }
  return undefined;
}
const transparencyBreak = (entries: readonly TransparencyEntry[]) =>
  chainBreak(LABELS.transparencyLog, entries, (entry) => utf8(entry.payload));

/**
 * The transparency log is one chain that keeps every head seen before, or a new log whose first entry names the
 * retired log that keeps them (`generation`); its entries, as they chain, for the rest.
 */
async function checkTransparencyLog({ previous, get }: CheckRun): Promise<{
  findings: Finding[];
  entries: TransparencyEntry[];
  heads: { seq: number; entryHash: string }[];
  payloads: LoggedEntry[];
  generation: number | undefined;
}> {
  const { findings, note, warn, alert } = recorder();
  // Transparency log, every page.
  const entries = await readWholeLog<TransparencyEntry>(get, "/api/transparency");
  const broken = await transparencyBreak(entries);
  note(
    "transparency chain",
    broken === undefined,
    broken ? `entry ${broken.seq} breaks the chain` : `${entries.length} entries`,
  );
  const payloads = entries.flatMap((entry): LoggedEntry[] => {
    // Read by what is chained, never by the outer kind, so a relabelled entry is still checked for what it is.
    const read = readTransparencyEntry(entry);
    // An unreadable payload can still belong to a valid chain.
    if (!read) return (warn(`transparency entry ${entry.seq}`, "chains, but this monitor cannot read its payload"), []);
    note(`transparency metadata ${entry.seq}`, read.outerMatches, "outer metadata must match the chained payload");
    const logged = { seq: entry.seq, ...(read.body as LoggedTransparency) };
    if (logged.kind === "recovered")
      warn(
        `transparency entry ${entry.seq}`,
        `the site was restored from an archive with rescue options (${String(logged.data.rescues)}); the entries after it announce again what they kept`,
      );
    return [logged];
  });
  const [opening] = payloads;
  const first = opening?.seq === 1 && opening.kind === "recovered" ? opening : undefined;
  const generation = Number.isSafeInteger(first?.data.retiredGeneration)
    ? (first!.data.retiredGeneration as number)
    : undefined;
  // Every head seen before must still be there, unchanged: the log only grows.
  let heads = [
    ...(previous.transparencyHistory ?? []),
    ...(previous.transparencyHead ? [previous.transparencyHead] : []),
  ];
  const missing = heads.find((head) => entries[head.seq - 1]?.entryHash !== head.entryHash);
  if (missing && first && generation !== undefined && generation > (previous.generation ?? 0)) {
    const restart = await retiredUnchanged(get, generation, heads, first.data);
    if (restart) {
      note("transparency only grows", true, `earlier heads still present in retired log ${generation}`);
      alert(
        "transparency restarted",
        `the site started a new log on ${first.day} from an archive. The log this monitor checked is retired log ${generation}, unchanged through entry ${restart.through}, and the new log's first entry follows its entry ${restart.follows}: check with the operator why the log was retired`,
      );
      heads = [];
    } else
      note(
        "transparency only grows",
        false,
        `entry ${missing.seq} changed or vanished, and the new log does not follow it`,
      );
  } else if (heads.length > 0)
    note(
      "transparency only grows",
      missing === undefined,
      missing === undefined ? "earlier heads still present" : `entry ${missing.seq} changed or vanished`,
    );
  return { findings, entries, heads, payloads, generation };
}

/**
 * Whether retired log `generation` is a chain that holds every head seen before, unchanged, and the entry a new
 * log's first `recovered` entry names (`data`), at or after the last of them. The retired log is read only for that.
 */
async function retiredUnchanged(
  get: CheckRun["get"],
  generation: number,
  heads: readonly { seq: number; entryHash: string }[],
  data: Extract<LoggedEntry, { kind: "recovered" }>["data"],
): Promise<{ through: number; follows: number } | undefined> {
  const retired = await readWholeLog<TransparencyEntry>(
    get,
    `/api/transparency/retired?generation=${generation}`,
  ).catch(() => undefined);
  const through = Math.max(...heads.map(({ seq }) => seq));
  const { previousHead, previousSeq } = data;
  if (
    !retired ||
    (await transparencyBreak(retired)) ||
    heads.some((head) => retired[head.seq - 1]?.entryHash !== head.entryHash) ||
    typeof previousSeq !== "number" ||
    previousSeq < through ||
    retired[previousSeq - 1]?.entryHash !== previousHead
  )
    return undefined;
  return { through, follows: previousSeq };
}

interface ServedEpoch {
  epochId: string;
  issueFrom?: string;
  issueUntil?: string;
  destroyed?: boolean;
  keys?: Partial<Record<string, string>>;
}

/**
 * Every key an epoch serves was announced in the log, once; every epoch the log announces is announced whole,
 * served or not; and the one the log says is issuing now is served under its announced window, as a browser
 * needs it to sign.
 */
async function checkKeys({ get, now }: CheckRun, payloads: readonly LoggedEntry[]): Promise<{ findings: Finding[] }> {
  const { findings, note } = recorder();
  const served = (await get<{ keys: ServedEpoch[] }>("/api/tickets/keys")).keys;
  for (const key of served) {
    // Every epoch must serve each key exactly as announced. Duplicate announcements can single out a browser.
    for (const purpose of KEY_PURPOSES) {
      const servedKey = key.keys?.[purpose];
      if (typeof servedKey !== "string") {
        note(`${purpose} key ${key.epochId}`, false, "not served");
        continue;
      }
      const servedHash = toHex(await sha256(fromBase64Url(servedKey)));
      const matching = entriesOf(payloads, keyName(purpose)).filter((entry) => entry.data.epochId === key.epochId);
      const logged = matching.length === 1 && matching[0]!.data.publicKeyHash === servedHash;
      note(
        `${purpose} key ${key.epochId}`,
        logged,
        logged ? "announced in the log, once" : "not in the transparency log, or announced twice",
      );
    }
  }
  const announced = KEY_PURPOSES.flatMap((purpose) => entriesOf(payloads, keyName(purpose)));
  for (const epochId of new Set(announced.map((entry) => entry.data.epochId)))
    note(`epoch ${String(epochId)}`, ...announcedWhole(announced.filter((entry) => entry.data.epochId === epochId)));
  const issuing = entriesOf(payloads, "ticket-key").filter(({ data }) => issuesAt(data, now));
  if (issuing.length !== 1) {
    note("epoch issuing now", false, `${issuing.length} epochs announced as issuing now`);
    return { findings };
  }
  const window = issuing[0]!.data;
  const servedAsAnnounced = served.some((key) => !key.destroyed && sameIssuingWindow(key, window));
  note(
    "epoch issuing now",
    servedAsAnnounced,
    `${String(window.epochId)} ${servedAsAnnounced ? "served as announced" : "not served as announced"}`,
  );
  return { findings };
}

/** Whether one epoch's announcements are whole: each purpose's key once, one forward window, a valid floor. */
function announcedWhole(announcements: readonly LoggedEntry[]): [boolean, string] {
  const window = ({ data }: LoggedEntry) => {
    const { issueFrom, issueUntil, redeemUntil } = data as Record<string, unknown>;
    return [issueFrom, issueUntil, redeemUntil].map((instant) => (typeof instant === "string" ? instant : ""));
  };
  const [issueFrom, issueUntil, redeemUntil] = window(announcements[0]!).map(Date.parse);
  const ticket = announcements.find((entry) => entry.kind === "ticket-key")?.data as
    { protocol?: { anonymityFloor?: unknown } } | undefined;
  const floor = ticket?.protocol?.anonymityFloor;
  if (KEY_PURPOSES.some((purpose) => announcements.filter((entry) => entry.kind === keyName(purpose)).length !== 1))
    return [false, "not every purpose's key is announced once"];
  if (announcements.some((entry) => window(entry).join() !== window(announcements[0]!).join()))
    return [false, "its keys are announced under different windows"];
  if (!(issueFrom! < issueUntil! && issueUntil! <= redeemUntil!)) return [false, "its window does not run forward"];
  if (!isAnonymityFloor(floor)) return [false, "its ticket key announces no valid anonymity floor"];
  return [true, "every key announced once, under one window"];
}

/** Each generation of the group replays to its served root, closes where its closing entry says, and has room. */
async function checkGroups(
  { previous, now, get }: CheckRun,
  payloads: readonly LoggedEntry[],
): Promise<{ findings: Finding[]; unlogged: NonNullable<MonitorState["unlogged"]> }> {
  const { findings, note } = recorder();
  // Replayed from the operations endpoint, every numbered change must give the root served for it, each `group-roots`
  // entry must hash those changes and chain from the last logged root, and the served root must be logged or younger
  // than its slot plus a grace period. A first sighting is forgotten only when the log covers its change.
  const roots = entriesOf(payloads, "group-roots");
  const unlogged = Object.fromEntries(
    Object.entries(previous.unlogged ?? {}).filter(([key]) => {
      const at = key.lastIndexOf(":");
      return !roots.some(
        (e) => e.data.groupId === key.slice(0, at) && Number(e.data.lastBatch) >= Number(key.slice(at + 1)),
      );
    }),
  );
  // Every generation the log names: the first is the members' group, each `group-renewal` opens the next.
  const generations = [
    MEMBERS_GROUP,
    ...entriesOf(payloads, "group-renewal").map((entry) => String(entry.data.opened)),
  ];
  const closedGenerations = entriesOf(payloads, "group-closed");
  for (const groupId of generations) {
    const path = `/api/groups/${encodeURIComponent(groupId)}`;
    const group = await get<{
      latest: { batchNo: number; root: string; slotMinutes?: number } | null;
      leafCount?: number;
      capacity?: number;
      slotMinutes?: number;
    }>(path);
    const operations = group.latest ? await readWholeLog<GroupOperationEntry>(get, `${path}/operations`) : [];
    if (group.latest) {
      note(
        `${groupId} root`,
        // Timed by the slot length its newest root was made under: the site's own may have changed since.
        ...(await checkGroupLog(
          operations,
          payloads,
          group.latest,
          group.latest.slotMinutes ?? group.slotMinutes,
          now,
          groupId,
          unlogged,
        )),
      );
    } else if (entriesOf(payloads, "group-roots").some((entry) => entry.data.groupId === groupId))
      // No root served is the state of a group nobody joined yet, not of one the log holds roots for.
      note(`${groupId} root`, false, "no root is served, but the log holds roots for this group");
    // A change this monitor saw unlogged keeps the root it was served with, and if the site no longer shows it,
    // it had the same time to reach the log.
    for (const [key, sighting] of Object.entries(previous.unlogged ?? {})) {
      const change = Number(key.slice(groupId.length + 1));
      if (key !== `${groupId}:${change}`) continue;
      const served = operations[change - 1];
      if (!served && now.getTime() > deadline(sighting.seen, group.slotMinutes))
        note(`${groupId} withdrawn change`, false, `change ${change} was served, then withdrawn, and never logged`);
      else if (served && served.root !== sighting.root)
        note(`${groupId} rewritten change`, false, `change ${change} was served before with another root`);
    }
    // A closed generation ends where its closing entry says, and nothing is logged for it after.
    const closing = closedGenerations.find((entry) => entry.data.groupId === groupId);
    if (closing) {
      const at = payloads.indexOf(closing);
      const roots = (from: readonly LoggedEntry[]) =>
        entriesOf(from, "group-roots").filter((entry) => entry.data.groupId === groupId);
      const later = roots(payloads.slice(at + 1)).length > 0;
      const finalRoot = roots(payloads.slice(0, at)).at(-1)?.data.finalRoot ?? "0";
      const closedWell = !later && closing.data.finalRoot === finalRoot && group.latest?.root === finalRoot;
      note(
        `${groupId} closed`,
        closedWell,
        closedWell ? "closed at its last logged root" : "changed after its closing entry, or closed at another root",
      );
    }
    // Past its capacity nobody can join; a renewal (a new generation) makes room.
    if (groupId === generations.at(-1) && group.leafCount !== undefined && group.capacity) {
      const { share, needsRenewal } = groupFill(group.leafCount, group.capacity);
      note(
        `${groupId} capacity`,
        !needsRenewal,
        `${group.leafCount} of ${group.capacity} places used (${(share * 100).toFixed(1)}%)${needsRenewal ? "; start a renewal" : ""}`,
      );
    }
  }
  return { findings, unlogged };
}

/**
 * Each publication is logged once and signed by its author; its document is served as logged unless a logged
 * moderation action hid or removed it; and its submissions log is one chain that only grows.
 */
async function checkPublications(
  { options, previous, get }: CheckRun,
  payloads: readonly LoggedEntry[],
): Promise<{ findings: Finding[]; submissionHeads: MonitorState["submissionHeads"] }> {
  const { findings, note } = recorder();
  // Logged moderation decides which documents may be missing: hidden or removed by a logged action.
  // A document missing without one still alarms, so a substitution cannot pass as "under review".
  const moderation = new Map<string, ModerationState>();
  for (const entry of entriesOf(payloads, "moderation")) {
    const state = moderation.get(entry.petitionId!) ?? NO_MODERATION;
    const action = entry.data.action as ModerationAction;
    moderation.set(entry.petitionId!, nextModeration(state, action, entry.day as Day) ?? state);
  }

  // Publish signatures and submissions logs.
  const submissionHeads: MonitorState["submissionHeads"] = {};
  const publications = entriesOf(payloads, "publish");
  // A petition is published once. A second entry would be checked like the first and then stand in for it.
  for (const petitionId of new Set(publications.map((entry) => entry.petitionId)))
    if (publications.filter((entry) => entry.petitionId === petitionId).length > 1)
      note(`publish ${petitionId}`, false, "logged more than once");
  for (const entry of publications) {
    const body = entry.data as {
      versionHash: string;
      credentialPublicKey: string;
      undertakingHash: string;
      authorCiphertextHash: string;
      authorStatementHash: string;
      assertion: { authenticatorData: string; clientDataJSON: string; signature: string };
    };
    // Against the origin and relying-party id recorded in the assertion itself: the monitored address
    // may differ from the one the publication was made on (a moved instance).
    const valid = await verifyPublishEvidence(
      fromHex(body.versionHash),
      body,
      createRecordedPasskeyVerifier(fromBase64Url(body.credentialPublicKey)),
    );
    note(`publish ${entry.petitionId}`, valid, valid ? "author signature valid" : "author signature does not verify");

    type ServedDocument = { document: string; versionHash: string; petitionId: string };
    const path = `/api/petitions/${entry.petitionId}/document`;
    const read = await readDocument<ServedDocument>(options, path);
    const served = "served" in read ? read.served : undefined;
    const matches =
      served !== undefined && (await documentMatchesPublication(served, { ...body, petitionId: entry.petitionId! }));
    const moderated = moderation.get(entry.petitionId!);
    if ("unreadable" in read) note(`document ${entry.petitionId}`, false, `could not be read (${read.unreadable})`);
    else if (moderated?.removedOn)
      note(
        `document ${entry.petitionId}`,
        !served,
        served ? "removed by a logged moderation action but still served" : "removed by a logged moderation action",
      );
    else if (moderated?.hidden && !served)
      note(`document ${entry.petitionId}`, true, "hidden for review by a logged moderation action");
    else
      note(
        `document ${entry.petitionId}`,
        matches,
        matches
          ? "served document matches the logged publication"
          : "served document missing or differs from the logged publication",
      );

    const log = {
      entries: await readWholeLog<{ seq: number; ciphertextHash: string; entryHash: string }>(
        get,
        `/api/petitions/${entry.petitionId}/submissions-log`,
      ),
    };
    const ok =
      log.entries[0]?.ciphertextHash === body.authorCiphertextHash &&
      !(await chainBreak(LABELS.submissionsLog, log.entries, (row) => fromHex(row.ciphertextHash)));
    const last = log.entries.at(-1);
    if (last) submissionHeads[entry.petitionId!] = { seq: last.seq, entryHash: last.entryHash };
    const earlier = previous.submissionHeads[entry.petitionId!];
    const grows = !earlier || log.entries[earlier.seq - 1]?.entryHash === earlier.entryHash;
    note(
      `submissions ${entry.petitionId}`,
      ok && grows,
      ok && grows
        ? `${log.entries.length} entries, chain valid`
        : "chain broken, rewritten or missing the author's first signature",
    );
  }

  for (const petitionId of Object.keys(previous.submissionHeads)) {
    if (!submissionHeads[petitionId]) note(`submissions ${petitionId}`, false, "previously monitored petition missing");
  }
  return { findings, submissionHeads };
}

const HISTORY_LENGTH = 100;

/**
 * Whether the public clock is still running: a stopped site keeps answering with the time it stopped at, and every
 * other check passes on a frozen log. A healthy answer is at most one slot behind this monitor, plus the grace for the
 * two clocks differing, and never ahead of it by more than that. The slot length is the site's own word, so it counts
 * only up to the longest slot a site can set (an hour). The log head is no such signal: a quiet log is a healthy one.
 */
function clockIsFresh(clock: unknown, now: Date): [boolean, string] {
  const { asOf, slotMinutes } = (clock ?? {}) as { asOf?: unknown; slotMinutes?: unknown };
  const at = typeof asOf === "string" ? Date.parse(asOf) : NaN;
  if (!Number.isFinite(at)) return [false, "no valid clock time"];
  const lagMinutes = (now.getTime() - at) / MINUTE;
  if (lagMinutes < -LOG_GRACE_MINUTES)
    return [false, `clock at ${asOf as string} is ${Math.round(-lagMinutes)} minutes ahead of this monitor`];
  const fresh = now.getTime() <= deadline(at, slotMinutes);
  return [
    fresh,
    fresh ? `clock at ${asOf as string}` : `clock stopped at ${asOf as string}, ${Math.round(lagMinutes)} minutes ago`,
  ];
}

interface GroupOperationEntry {
  batchNo: number;
  added: string[];
  root: string;
  size: number;
  /** The slot of the public clock it was made in. */
  slot: number;
}

/** A served root not yet logged may be at most this much older than its slot's end. */
const LOG_GRACE_MINUTES = 5;

/**
 * The latest a site may show what is due a slot after `from` (a fresh clock, a logged change): the slot, and the grace
 * for the two clocks differing. The slot length is the site's own word, so it counts only as core bounds it; the end
 * of the slot a change was made in, when the site says it, can only bring the deadline forward.
 */
const deadline = (from: number, statedSlotMinutes: unknown, slotEndsAt = Infinity) =>
  Math.min(slotEndsAt, from + effectiveSlotMinutes(statedSlotMinutes) * MINUTE) + LOG_GRACE_MINUTES * MINUTE;

/**
 * Replays the group's numbered changes and checks them against the log: the finding for its root. Each change not
 * logged yet is kept in `unlogged` with the time this monitor first saw it and its root; the first is due by the
 * `deadline` from that sighting.
 */
export async function checkGroupLog(
  operations: readonly GroupOperationEntry[],
  payloads: readonly LoggedTransparency[],
  latest: { batchNo: number; root: string },
  slotMinutes: number | undefined,
  now: Date,
  groupId: string,
  unlogged: NonNullable<MonitorState["unlogged"]>,
): Promise<[boolean, string]> {
  const tree = buildGroup([]);
  const roots = ["0"];
  for (const [index, operation] of operations.entries()) {
    if (operation.batchNo !== index + 1) return [false, `change ${operation.batchNo} is out of order`];
    for (const commitment of operation.added) tree.addMember(BigInt(commitment));
    const root = treeRoot(tree);
    if (root !== operation.root || tree.size !== operation.size)
      return [false, `change ${operation.batchNo} does not give its served root`];
    roots.push(root);
  }
  if (roots.at(-1) !== latest.root || operations.length !== latest.batchNo)
    return [false, "served root differs from the replayed changes"];

  // An entry belongs to the group it names. Every one names its group, so none is read as another's.
  const group = payloads.filter(
    (entry): entry is Extract<LoggedTransparency, { kind: "group-roots" }> =>
      entry.kind === "group-roots" && entry.data.groupId === groupId,
  );
  let covered = 0;
  let previousSlot: Slot | undefined;
  for (const entry of group) {
    const body = entry.data as {
      firstBatch: number;
      lastBatch: number;
      previousRoot: string;
      operationsHash: string;
      finalRoot: string;
      slot: number;
      slotMinutes: number;
    };
    if (body.firstBatch !== covered + 1 || body.lastBatch < body.firstBatch || body.lastBatch > operations.length)
      return [false, `slot entry for changes ${body.firstBatch}–${body.lastBatch} leaves a gap`];
    if (body.previousRoot !== roots[covered]) return [false, `slot entry ${body.firstBatch} starts from another root`];
    const slot = operations.slice(body.firstBatch - 1, body.lastBatch);
    const hash = toHex(
      await labelledHash(
        LABELS.groupOperations,
        canonicalBytes(slot.map(({ batchNo, added }) => ({ batchNo, added }))),
      ),
    );
    // Every change in the entry's slot, and the slots in time order.
    const inSlot = slot.every((operation) => operation.slot === body.slot);
    const entrySlot = { slotNo: body.slot, slotMinutes: body.slotMinutes };
    if (hash !== body.operationsHash || body.finalRoot !== roots[body.lastBatch] || !inSlot)
      return [false, `slot entry ${body.firstBatch}–${body.lastBatch} does not replay`];
    if (previousSlot && compareSlots(previousSlot, entrySlot) >= 0)
      return [false, `slot entry ${body.firstBatch} is not after the one before`];
    previousSlot = entrySlot;
    covered = body.lastBatch;
  }
  if (covered === latest.batchNo) return [true, `${latest.batchNo} changes replayed; latest root logged`];
  const [firstUnlogged, ...later] = operations.slice(covered);
  const sighting = ({ batchNo, root }: GroupOperationEntry) =>
    (unlogged[`${groupId}:${batchNo}`] ??= { seen: now.getTime(), root }).seen;
  for (const operation of later) sighting(operation);
  const madeIn = { slotNo: firstUnlogged!.slot, slotMinutes: slotMinutes ?? DEFAULT_SLOT_MINUTES };
  return now.getTime() <= deadline(sighting(firstUnlogged!), slotMinutes, slotEnd(madeIn).getTime())
    ? [true, `${latest.batchNo} changes replayed; the newest await their slot's entry`]
    : [false, `change ${firstUnlogged!.batchNo} is past its slot and not logged`];
}
