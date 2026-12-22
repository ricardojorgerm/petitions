// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The account's encrypted vault: blobs end-to-end encrypted under the Account Master Key and padded; the site stores
 * opaque blobs only.
 */
import { decryptBlob, encryptBlob, fromBase64Url, LABELS, toBase64Url } from "@petitions/crypto";
import { get, put, retryOnCode } from "../site/api.ts";
import { exclusive } from "../site/locks.ts";
import { deviceTable, isNumber, isObject, nullable, shaped } from "../site/device-tables.ts";
import { accountViews } from "./device.ts";
import type { UnlockedAccount } from "./index.ts";

export type SavedDetails = Record<string, unknown>;

/**
 * What the vault's "details" record holds: the details, or a mark that they were deleted. The mark is ordered
 * by the record's revision, not by a clock: details a device kept while signing are dropped when the mark was
 * written after the revision that device had seen (`storeSavedDetails`).
 */
type DetailsRecord = { kind: "saved"; details: SavedDetails } | { kind: "deleted" };

/**
 * The vault's records, by id, and what each holds, so a read or a write of an id has that record's type and no
 * other. A record kept by another part of the library is added to this map by that part (declaration merging),
 * since the account comes first in the library's order and imports none of them.
 */
export interface VaultRecords {
  details: DetailsRecord;
  /** The names given to the account's passkeys, by credential ID. */
  "passkey-names": Record<string, string>;
}
export type VaultId = keyof VaultRecords & string;

const blobPath = (id: VaultId) => `/api/account/blobs/vault/${id}`;

async function readVersioned<Id extends VaultId>(
  unlocked: UnlockedAccount,
  id: Id,
): Promise<{ value: VaultRecords[Id] | undefined; revision: number | null }> {
  const { data, revision } = await get<{ data: string | null; revision: number | null }>(blobPath(id));
  return {
    value: data
      ? await decryptBlob<VaultRecords[Id]>(unlocked.amk, LABELS.vault, unlocked.accountId, fromBase64Url(data), id)
      : undefined,
    revision,
  };
}

const MAX_ATTEMPTS = 8;

/** `updateVault`, also giving the record's revision afterwards; the operation sees the revision it is applied to. */
async function updateVersioned<Id extends VaultId>(
  unlocked: UnlockedAccount,
  id: Id,
  operation: (current: VaultRecords[Id] | undefined, revision: number | null) => VaultRecords[Id] | undefined,
): Promise<{ value: VaultRecords[Id] | undefined; revision: number | null }> {
  return retryOnCode(["blob-conflict"], MAX_ATTEMPTS, async () => {
    const { value, revision } = await readVersioned(unlocked, id);
    const next = operation(value === undefined ? undefined : structuredClone(value), revision);
    if (next === undefined) return { value, revision };
    const data = await encryptBlob(unlocked.amk, LABELS.vault, unlocked.accountId, next, 4096, id);
    const written = await put<{ revision: number }>(blobPath(id), { data: toBase64Url(data), revision });
    return { value: next, revision: written.revision };
  });
}

/**
 * Read → apply `operation` to the latest contents → write only if nobody wrote in between (and not at all when
 * it returns nothing: the blob stays as it is).
 * On a conflict the operation is applied again to the newer contents; it is never merged from
 * a stale copy, so a removal made on another device stays removed.
 */
export async function updateVault<Id extends VaultId>(
  unlocked: UnlockedAccount,
  id: Id,
  operation: (current: VaultRecords[Id] | undefined) => VaultRecords[Id] | undefined,
): Promise<VaultRecords[Id] | undefined> {
  return (await updateVersioned(unlocked, id, operation)).value;
}

/** This device's copy of the details record: the details, `null` once deleted, and the revision it reflects. */
export interface SavedDetailsCopy {
  details: SavedDetails | null;
  revision: number | null;
}
/** A stored value as a copy of the details record, or undefined. */
export const savedDetailsCopy = (value: unknown) =>
  shaped<SavedDetailsCopy>(value, { details: nullable(isObject), revision: nullable(isNumber) });
/**
 * Details kept while signing, waiting for the next check-in, with the details record's revision that this
 * device's copy reflected then: `null` when the device had no copy, and then any deletion counts as later.
 */
interface PendingDetails {
  details: SavedDetails;
  seenRevision: number | null;
}

/** The vault's details record as this device's copy keeps it. */
export async function loadSavedDetails(unlocked: UnlockedAccount): Promise<SavedDetailsCopy> {
  const { value, revision } = await readVersioned(unlocked, "details");
  return { details: value?.kind === "saved" ? value.details : null, revision };
}
/**
 * This device's copy of the saved details, so the signing page can fill them in without asking the site: the
 * account page's view of them (`accountViews`), which it keeps under the same name.
 */
export const SAVED_DETAILS_VIEW = "saved-details";
const copyId = (accountId: string) => `${accountId}:${SAVED_DETAILS_VIEW}`;
/** Details kept while signing, waiting for the next check-in: the vault is never written next to a signature. */
export const pendingSavedDetails = /* @__PURE__ */ deviceTable<PendingDetails>({
  prefix: "saved-details-pending:",
  sealed: true,
  decode: (stored) => shaped<PendingDetails>(stored, { details: isObject, seenRevision: nullable(isNumber) }),
  scope: "account",
});
const keepCopy = (accountId: string, copy: SavedDetailsCopy) =>
  accountViews.put(copyId(accountId), { value: copy, at: Date.now() });
const readCopy = async (accountId: string) =>
  savedDetailsCopy((await accountViews.get(copyId(accountId)).catch(() => undefined))?.value);
/** Whether the record is a deletion written after `seen`, the revision a device had seen; any, when it had none. */
const deletedSince = (current: DetailsRecord | undefined, revision: number | null, seen: number | null) =>
  current?.kind === "deleted" && (seen === null || (revision ?? 0) > seen);
/**
 * Saving and deleting the details run one at a time on this device: a check-in that read what was waiting
 * cannot write it back after the account page has deleted everything.
 */
const detailsWriter = <T>(accountId: string, work: () => Promise<T>) =>
  exclusive(`petitions-saved-details:${accountId}`, work);

/**
 * Writes `details` to the vault, or without them (the check-in) the ones waiting from a signature. What was
 * waiting goes only if nothing newer was kept meanwhile: a signing tab does not wait for the check-in. And it
 * is dropped, not written, when the vault holds a deletion written after the revision this device had seen
 * when it kept them, on this device or another.
 */
export async function storeSavedDetails(unlocked: UnlockedAccount, details?: SavedDetails): Promise<void> {
  await detailsWriter(unlocked.accountId, async () => {
    // Read before the details are written, so a change in between is seen as one.
    const waiting = await pendingSavedDetails.get(unlocked.accountId);
    const pending = details ? undefined : waiting;
    const value = details ?? pending?.details;
    if (!value) return;
    const written = await updateVersioned(unlocked, "details", (current, revision) =>
      pending && deletedSince(current, revision, pending.seenRevision) ? undefined : { kind: "saved", details: value },
    );
    const kept = written.value?.kind === "saved" ? written.value.details : null;
    await keepCopy(unlocked.accountId, { details: kept, revision: written.revision });
    await pendingSavedDetails.update(unlocked.accountId, (current) =>
      JSON.stringify(current) === JSON.stringify(waiting) ? undefined : current,
    );
  });
}
/**
 * Deletes the details: the vault keeps only a deletion mark (so other devices drop what they kept before it),
 * anything waiting goes, and this device's copy keeps no details, only the mark's revision, so details kept
 * here afterwards are known to be newer. The vault first: if that fails, this device still shows what it holds.
 */
export async function deleteSavedDetails(unlocked: UnlockedAccount): Promise<void> {
  await detailsWriter(unlocked.accountId, async () => {
    const { revision } = await updateVersioned(unlocked, "details", () => ({ kind: "deleted" }));
    await pendingSavedDetails.delete(unlocked.accountId);
    await keepCopy(unlocked.accountId, { details: null, revision });
  });
}
/** Details kept while signing that the vault does not have yet. */
export const savedDetailsPending = async (accountId: string): Promise<SavedDetails | undefined> =>
  (await pendingSavedDetails.get(accountId).catch(() => undefined))?.details;
/** The details this device knows, newest first; nothing is sent. */
export async function savedDetailsOnDevice(accountId: string): Promise<SavedDetails | undefined> {
  return (await savedDetailsPending(accountId)) ?? (await readCopy(accountId))?.details ?? undefined;
}
/**
 * Keeps details on this device now, with the revision of the details record its copy reflects (read on this
 * device, nothing is sent); the next check-in carries them to the vault.
 */
export async function queueSavedDetails(accountId: string, details: SavedDetails): Promise<void> {
  const seenRevision = (await readCopy(accountId))?.revision ?? null;
  // Under the record's lock, like the check-in's removal of what it sent: one cannot undo the other.
  await pendingSavedDetails.update(accountId, () => ({ details, seenRevision }));
}

/** The vault record `id`, opened with the account key, or `undefined` while none has been written. */
export async function readVault<Id extends VaultId>(
  unlocked: UnlockedAccount,
  id: Id,
): Promise<VaultRecords[Id] | undefined> {
  return (await readVersioned(unlocked, id)).value;
}
