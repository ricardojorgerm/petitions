// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Delivery lists shared as a link. The author's browser uploads a list's locked file part by part as it draws it, each
 * upload tied to a logged list opening and limited, part by part, to the size that opening can make; the file's size is
 * known once the upload completes. The recipient's press counts a download and opens the parts for six hours. The site
 * knows the file's name, never its link or key.
 */
import { bytesEqual, randomBytes, toBase64Url, utf8 } from "@petitions/crypto";
import { today, type CoreContext } from "../../context.ts";
import { addDays, epochMinutes, type Day } from "../../dates.ts";
import { Busy } from "../../errors.ts";
import { CHARACTER_LIMITS, DOCUMENT_DETAIL_LIMIT, type FieldType } from "../../field-model.ts";
import { isAllowed } from "../../lifecycle.ts";
import { storedDocument } from "../../petition-document.ts";
import type { SharedFiles } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import type { SharedListRow } from "../../rows.ts";
import {
  lockedBytes,
  MAX_SHARED_LIST_BYTES,
  partCount,
  partLength,
  PART_BYTES,
  PDF_OPENING,
} from "../../shared-lists.ts";

/** Days a link lives, and each extension gives. */
const LINK_DAYS = 90;
/** Minutes a press's token opens the file's parts for. */
const TOKEN_MINUTES = 6 * 60;
/** Ended lists the sweep empties in one run. */
const SWEEP_BATCH = 100;

/** The largest list an opening can make: the costliest printed character and row measured, with a margin. */
const BASE_BYTES = 1_000_000;
const BYTES_PER_CHARACTER = 256;
const ROW_BYTES = 15_000;
/** The characters a list prints of a field: a document prints its type's name and its number. */
const PRINTED_CHARACTERS: Readonly<Record<FieldType, number>> = {
  ...CHARACTER_LIMITS,
  identityDocument: CHARACTER_LIMITS.identityDocument + DOCUMENT_DETAIL_LIMIT,
};

/** The largest locked file a list of `rows` signatures on a form of `fields`, under `document`, may be. */
export function sharedListAllowance(rows: number, document: string, fields: readonly { type: FieldType }[]): number {
  const rowBytes =
    ROW_BYTES + BYTES_PER_CHARACTER * fields.reduce((sum, { type }) => sum + PRINTED_CHARACTERS[type], 0);
  const listBytes = BASE_BYTES + BYTES_PER_CHARACTER * utf8(document).length + rows * rowBytes;
  return Math.min(MAX_SHARED_LIST_BYTES, lockedBytes(listBytes));
}

const partName = (fileId: string, n: number) => `${fileId}/${n}`;

export interface ShareRequest {
  exportNo: number;
  fileId: string;
  /** The author's own copy of the link, encrypted in their browser: opaque to the site. */
  authorLink: string;
}

export type ShareRefusal = "retrieve-not-allowed" | "export-not-current" | "export-already-shared" | "list-invalid";

/** Starts uploading a list's locked file under a new name; any other unfinished upload of the petition is dropped. */
export async function startSharedList(
  context: CoreContext,
  petitionId: string,
  request: ShareRequest,
): Promise<Result<void, ShareRefusal>> {
  return context.storage.transaction(async (transaction) => {
    const locked = await transaction.lockPetition(petitionId, "update");
    if (!locked || !isAllowed("retrieve", locked.state) || locked.moderation.removedOn)
      return err("retrieve-not-allowed");
    const day = today(context);
    const opening = (await transaction.listRetrievals(locked.id)).at(-1);
    if (opening?.exportNo !== request.exportNo || opening.day < addDays(day, -1)) return err("export-not-current");
    const version = await transaction.getPetitionVersion(locked.id);
    const fields = storedDocument(version)?.signerFields ?? [];
    const allowedBytes = sharedListAllowance(opening.submissionCount, version?.document ?? "", fields);
    if (await transaction.sharedListOfOpening(locked.id, request.exportNo)) return err("export-already-shared");
    if (await transaction.getSharedList(request.fileId)) return err("list-invalid");
    await transaction.endSharedList(locked.id, "uploading");
    await transaction.insertSharedList({ ...request, allowedBytes, petitionId: locked.id, expiresOn: addDays(day, 1) });
    return ok(undefined);
  });
}

type UploadPart = { petitionId: string; fileId: string; number: number; length: number };
type PartRefusal = "not-found" | "list-invalid" | "list-too-large";

/** A new full or final part, or a retry of the latest part whose answer may have been lost. */
export async function checkSharedListPart(
  context: CoreContext,
  part: UploadPart,
): Promise<Result<"next" | "stored", PartRefusal>> {
  const upload = await context.storage.getSharedList(part.fileId);
  if (
    !upload ||
    upload.petitionId !== part.petitionId ||
    upload.state !== "uploading" ||
    upload.expiresOn < today(context)
  )
    return err("not-found");
  const { number, length } = part;
  if (number < 1 || length < 1 || length > PART_BYTES) return err("list-invalid");
  const before = (number - 1) * PART_BYTES;
  const after = before + length;
  if (number === upload.partsStored && upload.bytes === after) return ok("stored");
  if (number !== upload.partsStored + 1 || upload.bytes !== before) return err("list-invalid");
  if (after > upload.allowedBytes) {
    await context.storage.dropSharedList(upload.fileId);
    return err("list-too-large");
  }
  return ok("next");
}

/** Storage, completion and cleanup of a file take turns across servers, on a connection outside the request pool. */
const fileLock = (fileId: string) => `shared-list:${fileId}`;

export async function storeSharedListPart(
  context: CoreContext,
  files: SharedFiles,
  part: UploadPart,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Result<void, PartRefusal>> {
  const { fileId, number, length } = part;
  if (bytes.length !== length || (number === 1 && !bytesEqual(bytes.subarray(0, PDF_OPENING.length), PDF_OPENING)))
    return err("list-invalid");
  const result = await context.storage.withAdvisoryLock<Result<void, PartRefusal>>(fileLock(fileId), async () => {
    const checked = await checkSharedListPart(context, part);
    if (!checked.ok) return checked;
    if (checked.value === "stored") return ok(undefined);
    await files.put(partName(fileId, number), bytes);
    const stored = await context.storage.recordSharedListPart(fileId, number, (number - 1) * PART_BYTES + length);
    return stored ? ok(undefined) : err("not-found");
  });
  if (result === undefined) throw new Busy();
  return result;
}

/** What the author's browser says it sent: the file's name and its size. */
export type CompleteRequest = Pick<SharedListRow, "fileId" | "bytes">;

/** Publishes a fully stored file, or confirms a completion whose answer was lost. */
export async function completeSharedList(
  context: CoreContext,
  petitionId: string,
  request: CompleteRequest,
): Promise<Result<void, "not-found" | "list-invalid">> {
  const result = await context.storage.withAdvisoryLock(fileLock(request.fileId), () =>
    context.storage.transaction<Result<void, "not-found" | "list-invalid">>(async (transaction) => {
      const petition = await transaction.lockPetition(petitionId, "update");
      if (!petition || !isAllowed("retrieve", petition.state) || petition.moderation.removedOn) return err("not-found");
      const day = today(context);
      const live = await transaction.findSharedList(petitionId, "live");
      if (live?.fileId === request.fileId) return live.expiresOn < day ? err("not-found") : ok(undefined);
      const upload = await transaction.lockSharedList(petitionId, "uploading");
      if (!upload || upload.expiresOn < day) return err("not-found");
      if (upload.fileId !== request.fileId || upload.bytes !== request.bytes || upload.bytes === 0)
        return err("list-invalid");
      await transaction.endSharedList(petitionId, "live");
      await transaction.makeSharedListLive(upload.fileId, addDays(day, LINK_DAYS));
      return ok(undefined);
    }),
  );
  if (result === undefined) throw new Busy();
  return result;
}

/** The petition's link lives 90 days from today. */
export async function extendSharedList(context: CoreContext, petitionId: string): Promise<Result<void, "not-found">> {
  const day = today(context);
  const extended = await context.storage.extendSharedList(petitionId, day, addDays(day, LINK_DAYS));
  return extended ? ok(undefined) : err("not-found");
}

/** The petition's link stops at once; the sweep removes its file. */
export async function deleteSharedList(context: CoreContext, petitionId: string): Promise<void> {
  await context.storage.endSharedList(petitionId, "live");
}

/** The petition's link as its author's delivery page shows it. */
export type SharedListStatus = Pick<SharedListRow, "fileId" | "expiresOn" | "downloads" | "bytes" | "authorLink"> & {
  downloadsAllowed: number;
};

export async function sharedListStatus(context: CoreContext, petitionId: string): Promise<SharedListStatus | null> {
  const live = await context.storage.findSharedList(petitionId, "live");
  if (!live || live.expiresOn < today(context)) return null;
  const { fileId, expiresOn, downloads, bytes, authorLink } = live;
  return {
    fileId,
    expiresOn,
    downloads,
    downloadsAllowed: context.config.sharedLists.downloadsPerLink,
    bytes,
    authorLink,
  };
}

/** The link's list while it may be downloaded: live, and not past its last day. */
async function downloadable(context: CoreContext, fileId: string): Promise<SharedListRow | undefined> {
  const list = await context.storage.getSharedList(fileId);
  return list?.state === "live" && list.expiresOn >= today(context) ? list : undefined;
}

/** What a link's recipient is shown: one answer, "not found", for a link unknown, expired or deleted. */
export async function sharedListFacts(
  context: CoreContext,
  fileId: string,
): Promise<Result<{ bytes: number; expiresOn: Day; downloadsLeft: number }, "not-found">> {
  const list = await downloadable(context, fileId);
  if (!list) return err("not-found");
  const downloadsLeft = Math.max(0, context.config.sharedLists.downloadsPerLink - list.downloads);
  return ok({ bytes: list.bytes, expiresOn: list.expiresOn, downloadsLeft });
}

const tokenMac = async (context: CoreContext, fileId: string, stamp: string) =>
  toBase64Url(await context.secretBox.mac("shared-list-download", utf8(`${fileId}.${stamp}`)));

/** The recipient's press: counts one download, and answers the token its part requests carry. Nothing is stored. */
export async function pressSharedListDownload(
  context: CoreContext,
  fileId: string,
): Promise<Result<{ token: string }, "not-found" | "downloads-used-up">> {
  const { downloadsPerLink } = context.config.sharedLists;
  if (!(await context.storage.countSharedListDownload(fileId, today(context), downloadsPerLink)))
    return err((await downloadable(context, fileId)) ? "downloads-used-up" : "not-found");
  const stamp = `${epochMinutes(context.clock.now())}.${toBase64Url(randomBytes(8))}`;
  return ok({ token: `${stamp}.${await tokenMac(context, fileId, stamp)}` });
}

/** Whether `token` is one a press on this link gave in the last six hours. */
async function tokenOpens(context: CoreContext, fileId: string, token: string): Promise<boolean> {
  const [, stamp, minute, mac] = /^((\d{1,12})\.[\w-]{11})\.([\w-]{43})$/.exec(token) ?? [];
  if (!stamp || !minute || !mac) return false;
  const age = epochMinutes(context.clock.now()) - Number(minute);
  return age >= -1 && age <= TOKEN_MINUTES && bytesEqual(utf8(mac), utf8(await tokenMac(context, fileId, stamp)));
}

/** The object and length for a valid part request, checked before the store is opened. */
export async function sharedListPart(
  context: CoreContext,
  fileId: string,
  n: number,
  token: string,
): Promise<Result<{ length: number; name: string }, "not-found" | "resume-token-invalid">> {
  if (!(await tokenOpens(context, fileId, token))) return err("resume-token-invalid");
  const list = await downloadable(context, fileId);
  if (!list || n < 1 || n > partCount(list.bytes)) return err("not-found");
  return ok({ length: partLength(list.bytes, n), name: partName(fileId, n) });
}

/**
 * Removes ended lists' files from the store: every part recorded and the one after it, which a server may have stored
 * without recording, since parts are taken only in order. A removal that fails leaves its list to the next run.
 */
export async function sweepSharedLists(context: CoreContext, files: SharedFiles): Promise<void> {
  const failures: unknown[] = [];
  for (const { fileId } of await context.storage.listUnsweptSharedLists(SWEEP_BATCH)) {
    try {
      await context.storage.withAdvisoryLock(fileLock(fileId), async () => {
        const list = await context.storage.getSharedList(fileId);
        if (!list || !(list.state === "dropped" || (list.state === "gone" && list.partsStored > 0))) return;
        for (let n = 1; n <= list.partsStored + 1; n++) await files.delete(partName(fileId, n));
        await context.storage.forgetSharedListParts(fileId);
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "shared list cleanup incomplete");
}
