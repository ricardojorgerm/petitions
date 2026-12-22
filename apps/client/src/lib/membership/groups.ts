// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Fetching what a proof needs: the current ticket epoch key from the public key log, and the eligible group's
 * commitments at the newest public root, extended by this device's own admission answer until its slot closes.
 */
import { MAX_PENDING_HOURS, pendingLifetime } from "@petitions/core/constants";
import { KEY_PURPOSES, type KeyPurpose } from "@petitions/core/key-purposes";
import { fromBase64Url, sha256, toHex, utf8 } from "@petitions/crypto";
import { CodedError, get } from "../site/api.ts";
import { deviceTable, isAny, isArray, isNumber, isString, optional, shaped } from "../site/device-tables.ts";
import {
  epochKeyLogged,
  loggedActiveEpoch,
  loggedAnonymityFloor,
  openGenerations,
  verifiedLog,
  type LoggedRoot,
  type VerifiedLog,
} from "../site/transparency.ts";
import { prove, rootOf } from "./prover.ts";
import type { BasePageData } from "../site/page.ts";

export interface EpochKey {
  epochId: string;
  issueFrom: Date;
  issueUntil: Date;
  redeemUntil: Date;
  /** Each purpose's key (SPKI), which signs tickets of that purpose only: just the keys the log announces, once. */
  keys: Partial<Record<KeyPurpose, Uint8Array>>;
}

/** An epoch as `/api/tickets/keys` serves it. */
interface ServedEpoch {
  epochId: string;
  issueFrom: string;
  issueUntil: string;
  redeemUntil: string;
  keys: Record<KeyPurpose, string>;
  destroyed: boolean;
}

const servedEpochs = async () => (await get<{ keys: ServedEpoch[] }>("/api/tickets/keys", true)).keys;

/** A served epoch with the keys the verified log announces for it: the one place an epoch's keys come from. */
async function announcedEpoch(log: VerifiedLog | undefined, key: ServedEpoch): Promise<EpochKey> {
  const keys: EpochKey["keys"] = {};
  for (const purpose of KEY_PURPOSES) {
    const spki = fromBase64Url(key.keys[purpose]);
    if (await epochKeyLogged(log, purpose, key.epochId, spki)) keys[purpose] = spki;
  }
  return {
    epochId: key.epochId,
    issueFrom: new Date(key.issueFrom),
    issueUntil: new Date(key.issueUntil),
    redeemUntil: new Date(key.redeemUntil),
    keys,
  };
}

/**
 * The epoch issuing tickets now, by this device's clock: the single one the verified log announces, served
 * with the window announced. The site's answer gives its keys and never chooses it: an epoch taken from the
 * served windows could be one handed to this browser alone, whose tickets would hide among no others.
 */
export async function currentEpochKey(now?: Date): Promise<EpochKey | undefined> {
  const log = await verifiedLog();
  const logged = log && loggedActiveEpoch(log, now);
  if (!logged) return undefined;
  const key = (await servedEpochs()).find(
    (candidate) =>
      !candidate.destroyed &&
      candidate.epochId === logged.epochId &&
      candidate.issueFrom === logged.issueFrom &&
      candidate.issueUntil === logged.issueUntil,
  );
  return key && announcedEpoch(log, key);
}

/** The epoch a ticket was issued in, as served. */
export async function epochKeyById(epochId: string): Promise<EpochKey | undefined> {
  const key = (await servedEpochs()).find((candidate) => candidate.epochId === epochId);
  return key && announcedEpoch(await verifiedLog(), key);
}

export type GroupState =
  | { status: "ready"; groupId: string; commitments: string[]; root: string }
  | { status: "not-member" }
  | { status: "below-floor"; size: number }
  | { status: "full" }
  | { status: "anonymity-floor-unavailable" }
  /** The served members do not extend a logged root, or a root served earlier was not the one logged. */
  | { status: "unlogged" };

/** Why a group that is not ready cannot be proved in, as the code the pages explain: "root-unknown" otherwise. */
const NOT_READY: Partial<Record<GroupState["status"], string>> = {
  "below-floor": "root-below-floor",
  full: "group-full",
  "anonymity-floor-unavailable": "epoch-unavailable",
  unlogged: "group-unlogged",
};

/** The group, ready to prove in, or the reason it is not. */
function readyGroup(group: GroupState) {
  if (group.status !== "ready") throw new CodedError(NOT_READY[group.status] ?? "root-unknown");
  return group;
}

/**
 * A proof in the family's group whose root is the published one. Cached members that give another tree are
 * dropped, in every open generation, and the group read whole and proved in once more, before the person is
 * told anything.
 */
export async function proveInGroup<Proof extends { merkleTreeRoot: string }>(
  family: string,
  commitment: string,
  run: (group: ReturnType<typeof readyGroup>) => Promise<Proof>,
  loaded?: GroupState,
): Promise<Proof> {
  for (let again = true; ; again = false) {
    const group = readyGroup(loaded ?? (await loadGroup(family, commitment)));
    const proof = await run(group);
    if (proof.merkleTreeRoot === group.root) return proof;
    await groupCaches.deleteMany(openGenerations(await verifiedLog(), family)).catch(() => undefined);
    if (!again) throw new CodedError("root-unknown");
    loaded = undefined;
  }
}

/** A membership proof of the family's group bound to `statement`, with the page's proving files (`proveInGroup`). */
export const proveMembership = (
  family: string,
  commitment: string,
  statement: { identitySecret: Uint8Array; scope: Uint8Array; message: Uint8Array },
  page: Pick<BasePageData, "treeDepth" | "artifacts">,
  onProgress: (percent: number) => void = () => undefined,
) =>
  proveInGroup(family, commitment, (group) =>
    prove(
      { ...statement, commitments: group.commitments, treeDepth: page.treeDepth, artifacts: page.artifacts },
      onProgress,
    ),
  );

interface GroupResponse {
  latest: { batchNo: number; root: string } | null;
  from: number;
  commitments: string[];
  leafCount: number;
  checkpoint: { batchNo: number; leafCount: number };
  capacity: number;
}

/** Members up to a checkpoint (public data, kept unsealed). */
interface CachedGroup {
  batchNo: number;
  leaves: string[];
}

/** The cached members, by generation. */
export const groupCaches = /* @__PURE__ */ deviceTable<CachedGroup>({
  prefix: "group-cache:",
  sealed: false,
  decode: (stored) => shaped<CachedGroup>(stored, { batchNo: isNumber, leaves: isArray }),
  scope: "public",
});

async function fetchMembers(groupId: string): Promise<{ response: GroupResponse; leaves: string[] }> {
  const path = `/api/groups/${encodeURIComponent(groupId)}`;
  const cached = await groupCaches.get(groupId).catch(() => undefined);
  if (cached) {
    const response = await get<GroupResponse>(`${path}?since=${cached.batchNo}`, true);
    // The answer continues exactly where the cache ends, or the cache is not used.
    if (response.from === cached.leaves.length && response.from > 0) {
      return { response, leaves: [...cached.leaves, ...response.commitments] };
    }
  }
  const response = await get<GroupResponse>(path, true);
  return { response, leaves: response.commitments };
}

/**
 * The admission answer: the commitments added after the public members, through this
 * device's own, and the root they give. Kept sealed (it names this identity's commitment) until the
 * public members reach it.
 */
export interface PrivateGroupView {
  /** The generation it is for. */
  groupId: string;
  from: number;
  added: string[];
  batchNo: number;
  root: string;
}

type KeptView = PrivateGroupView & { expiresAt?: number };
/** The kept admission answers, by generation, until the public members reach them or 72 hours pass. */
export const privateViews = /* @__PURE__ */ deviceTable<KeptView>({
  prefix: "group-private:",
  sealed: true,
  decode: (stored) =>
    shaped<KeptView>(stored, {
      groupId: isString,
      from: isNumber,
      added: isArray,
      batchNo: isNumber,
      root: isString,
      expiresAt: optional(isNumber),
    }),
  scope: "device",
  expiresAt: (view) => view.expiresAt,
});

export async function keepPrivateView(view: PrivateGroupView): Promise<void> {
  await privateViews
    .update(view.groupId, (previous) => ({
      ...view,
      expiresAt:
        previous?.root === view.root && previous.expiresAt !== undefined
          ? previous.expiresAt
          : Date.now() + pendingLifetime(MAX_PENDING_HOURS),
    }))
    .catch(() => undefined);
}

/** The kept admission answer, if it continues exactly where the public members end and gives its root. */
async function privateView(groupId: string, commitment: string, leaves: string[]) {
  const view = await privateViews.get(groupId).catch(() => undefined);
  if (!view) return undefined;
  if (leaves.includes(commitment)) {
    await privateViews.delete(groupId).catch(() => undefined);
    return undefined;
  }
  const advanced = leaves.length - view.from;
  if (advanced < 0 || advanced > view.added.length || !view.added.includes(commitment)) return undefined;
  if (view.added.slice(0, advanced).some((leaf, index) => leaf !== leaves[view.from + index])) return undefined;
  const added = view.added.slice(advanced);
  return (await rootOf([...leaves, ...added])) === view.root ? { ...view, from: leaves.length, added } : undefined;
}

/** Whether this identity has an entry in one generation: known from the members anyone may download. */
export async function inGeneration(groupId: string, commitment: string): Promise<boolean> {
  const { leaves } = await fetchMembers(groupId);
  return leaves.includes(commitment) || (await privateView(groupId, commitment, leaves)) !== undefined;
}

/** Whether this identity has an entry in an open generation of the family. */
export async function inGroup(family: string, commitment: string): Promise<boolean> {
  for (const groupId of openGenerations(await verifiedLog(), family))
    if (await inGeneration(groupId, commitment)) return true;
  return false;
}

interface RememberedRoot {
  groupId: string;
  batchNo: number;
  root: string;
  /** The leaves of the tree this device was shown: leaves are never removed, so they fix the tree. */
  leafCount: number;
}
const isRememberedRoot = (entry: unknown) =>
  shaped<RememberedRoot>(entry, { groupId: isString, batchNo: isNumber, root: isString, leafCount: isAny }) !==
  undefined;
/**
 * The remembered roots are evidence, not a cache the log can rebuild: one dropped by two tabs writing at once
 * is never checked. Every read-then-write of them is an `update`, under the record's lock.
 */
export const rememberedRoots = /* @__PURE__ */ deviceTable<RememberedRoot[]>({
  prefix: "unlogged-roots-2",
  sealed: false,
  decode: (stored) => (Array.isArray(stored) && stored.every(isRememberedRoot) ? stored : undefined),
  scope: "public",
});
interface AuthenticatedRoot {
  root: string;
  digest: string;
}
/** The logged root each generation's members were last checked against, and a digest of the leaves that gave it. */
export const authenticatedRoots = /* @__PURE__ */ deviceTable<AuthenticatedRoot>({
  prefix: "group-authenticated:",
  sealed: false,
  decode: (stored) => shaped<AuthenticatedRoot>(stored, { root: isString, digest: isString }),
  scope: "public",
});

/**
 * The served members extend the log's newest root for the group: its first `size` leaves give that root. Every
 * answer is checked: the prover worker computes the root once per logged root, and later answers must carry
 * exactly the leaves that gave it.
 */
async function extendsLoggedRoot(groupId: string, leaves: string[], logged: LoggedRoot) {
  if (logged.size > leaves.length) return false;
  const prefix = leaves.slice(0, logged.size);
  const digest = toHex(await sha256(utf8(prefix.join(","))));
  const verified = await authenticatedRoots.get(groupId).catch(() => undefined);
  if (verified?.root === logged.root && verified.digest === digest) return true;
  if ((await rootOf(prefix)) !== logged.root) return false;
  await authenticatedRoots.put(groupId, { root: logged.root, digest }).catch(() => undefined);
  return true;
}

/**
 * Roots this device was shown before they were logged: once the logged members reach the tree it was shown,
 * the first `leafCount` of them, checked against the log by `extendsLoggedRoot`, must give that root. Leaves are
 * never removed, so this is the whole replay; a root shown to this device alone fails here, and the evidence is
 * kept. A batch has one root: `latest` with another than the one remembered for its batch is a contradiction.
 * A `latest` after the logged root is remembered, however many there are, until the log reaches it.
 */
async function rememberedRootsHold(
  groupId: string,
  leaves: string[],
  logged: LoggedRoot,
  latest: { batchNo: number; root: string },
): Promise<boolean> {
  let hold = true;
  await rememberedRoots
    .update("", async (remembered = []) => {
      const keep: RememberedRoot[] = [];
      for (const entry of remembered) {
        const mine = entry.groupId === groupId;
        if (mine && entry.batchNo === latest.batchNo && entry.root !== latest.root) {
          hold = false;
          return remembered;
        }
        if (!mine || !Number.isInteger(entry.leafCount) || entry.leafCount > logged.size) {
          keep.push(entry);
          continue;
        }
        if ((await rootOf(leaves.slice(0, entry.leafCount))) !== entry.root) {
          hold = false;
          return remembered;
        }
      }
      const known = keep.some((entry) => entry.groupId === groupId && entry.batchNo === latest.batchNo);
      if (latest.batchNo > logged.lastBatch && !known)
        return [...keep, { groupId, batchNo: latest.batchNo, root: latest.root, leafCount: leaves.length }];
      return keep.length === remembered.length ? remembered : keep;
    })
    .catch(() => undefined);
  return hold;
}

/**
 * The group to prove against: the newest open generation, from the verified log, in which this
 * identity is ready, else an older one. During a renewal a moved member proves in the new generation once
 * it reaches the floor, and in the old one until then. A list the log does not back, in any generation,
 * stops here (the evidence is kept); otherwise the newest generation's state says why none is ready.
 */
export async function loadGroup(family: string, commitment: string): Promise<GroupState> {
  const log = await verifiedLog();
  const anonymityFloor = log && loggedAnonymityFloor(log);
  if (anonymityFloor === undefined) return { status: "anonymity-floor-unavailable" };
  let newestNonReadyMembershipState: GroupState | undefined;
  for (const groupId of openGenerations(log, family)) {
    const state = await loadGeneration(groupId, commitment, anonymityFloor);
    if (state.status === "ready" || state.status === "unlogged") return state;
    if (state.status !== "not-member") newestNonReadyMembershipState ??= state;
  }
  return newestNonReadyMembershipState ?? { status: "not-member" };
}

/**
 * Downloads the group (so the site never learns which member is about to prove): the whole of it the
 * first time, then only what changed after a cached checkpoint. A newcomer whose slot is still open
 * adds their own admission answer. Accepts the root only if it extends the last logged one, and counts
 * the anonymity floor on the logged members only: changes since the logged root cannot make a small
 * group look large. A root not yet logged is remembered and checked against its slot's entry later. The
 * prover worker rebuilds the tree; callers check that the proof's root is the published one and drop
 * the cache if it is not.
 */
async function loadGeneration(groupId: string, commitment: string, anonymityFloor: number): Promise<GroupState> {
  // A root logged between reading the members and reading the log makes the one served look old: the members
  // are read once more before that is taken as a list the log does not back.
  let state = await readGeneration(groupId, commitment, anonymityFloor);
  if (state === "older-root") state = await readGeneration(groupId, commitment, anonymityFloor);
  if (state !== "older-root" && state.status !== "unlogged") return state;
  await groupCaches.delete(groupId).catch(() => undefined);
  return { status: "unlogged" };
}

/** One read of the group: its state, or "older-root" when the members served are older than the log's newest root. */
async function readGeneration(
  groupId: string,
  commitment: string,
  anonymityFloor: number,
): Promise<GroupState | "older-root"> {
  const { response, leaves: publicLeaves } = await fetchMembers(groupId);
  if (publicLeaves.length !== response.leafCount) {
    await groupCaches.delete(groupId).catch(() => undefined);
    return { status: "not-member" };
  }
  if (response.checkpoint.leafCount > 0)
    await groupCaches
      .put(groupId, {
        batchNo: response.checkpoint.batchNo,
        leaves: publicLeaves.slice(0, response.checkpoint.leafCount),
      })
      .catch(() => undefined);
  const privateExtension = await privateView(groupId, commitment, publicLeaves);
  const leaves = privateExtension ? [...publicLeaves, ...privateExtension.added] : publicLeaves;
  const latest = privateExtension ?? response.latest;
  if (!latest) return { status: "not-member" };
  if (leaves.length > response.capacity) return { status: "full" };
  if (!leaves.includes(commitment)) return { status: "not-member" };
  // The log's newest root for the group, read after the members: its change number and size are the log's, never
  // the site's, so the floor counts the logged members only.
  const logged = (await verifiedLog())?.groups[groupId];
  if (!logged) return { status: "below-floor", size: 0 };
  if (latest.batchNo < logged.lastBatch) return "older-root";
  // A root after the logged one is for a later change, never another root for a logged change.
  if (
    (latest.batchNo === logged.lastBatch && latest.root !== logged.root) ||
    !(await extendsLoggedRoot(groupId, leaves, logged)) ||
    !(await rememberedRootsHold(groupId, leaves, logged, latest))
  )
    return { status: "unlogged" };
  if (logged.size < anonymityFloor) return { status: "below-floor", size: logged.size };
  return { status: "ready", groupId, commitments: leaves, root: latest.root };
}
