// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Projections used by both archive verification and restore. */
import { canonicalize, chainHash, LABELS, utf8 } from "@petitions/crypto";
import { buildGroup } from "@petitions/crypto/semaphore-identity";
import type { ArchiveEntry, ArchiveRecords } from "./archive-records.ts";
import { parseSignedDocument, type PetitionDocument } from "./petition-document.ts";
import type { GroupRootRow, PetitionRow, PetitionVersionRow, StoredRetrievalRow } from "./rows.ts";
import { petitionProjection } from "./services/petitions/publish.ts";
import { NO_MODERATION, nextModeration, type ModerationState } from "./visibility.ts";

/**
 * The petition row, version row and document an archived petition record stands for; throws when the record is
 * incoherent.
 */
export async function derivePetition(record: ArchiveRecords["petition"]): Promise<{
  petition: PetitionRow;
  version: PetitionVersionRow;
  document?: PetitionDocument;
}> {
  const { version, erased, removedOn, ...facts } = record;
  let projection: Awaited<ReturnType<typeof petitionProjection>>;
  let document: PetitionDocument | undefined;
  if (removedOn !== null) {
    if (!erased || version.document !== null) throw new Error("a removed petition must carry its erased projection");
    if (facts.privateKeyWraps.length !== 0 || facts.reviewedCount !== null)
      throw new Error("a removed petition retains erased data");
    projection = { ...erased, id: facts.id, title: "", summary: "", recipient: "" };
  } else {
    if (erased || version.document === null) throw new Error("a petition that is not removed must carry its document");
    document = parseSignedDocument(JSON.parse(version.document));
    if (!document) throw new Error("a document has an invalid shape");
    // Stored as publication stores it: the exact bytes its version hash covers.
    if (version.document !== canonicalize(document)) throw new Error("a document is not stored in canonical form");
    projection = await petitionProjection(document);
    if (projection.id !== facts.id) throw new Error("a document names another petition");
  }
  return {
    petition: { ...facts, ...projection, moderation: NO_MODERATION },
    version: { ...version, petitionId: projection.id, versionHash: projection.currentVersionHash },
    ...(document && { document }),
  };
}

function bothOrNeither(first: unknown, second: unknown, message: string): void {
  if ((first === null) !== (second === null)) throw new Error(message);
}

/** The resume token and its expiry are kept or cleared together, as expiry and erasure clear them. */
export function deriveRetrieval(record: ArchiveRecords["retrieval"]): StoredRetrievalRow {
  const { resumeTokenHash, resumeExpires, ...row } = record;
  bothOrNeither(resumeTokenHash, resumeExpires, "a retrieval keeps only half of its resume token");
  return resumeTokenHash === null || resumeExpires === null
    ? { ...row, resumeTokenHash: null, resumeExpires: null }
    : { ...row, resumeTokenHash, resumeExpires };
}

/** The moderation state after `action`; throws when the action does not apply at the revision it names. */
export function advanceModeration(
  previous: ModerationState,
  action: ArchiveRecords["moderationAction"],
): ModerationState {
  const next = nextModeration(previous, action.action, action.day);
  if (!next || next.revision !== action.revision)
    throw new Error(`moderation action ${action.id} does not apply at revision ${action.revision}`);
  return next;
}

/** A group built in change order, retaining the tree between changes. */
export class ArchiveGroup {
  private readonly tree = buildGroup([]);
  private lastBatch = 0;
  private readonly commitments = new Set<string>();

  add(change: ArchiveRecords["groupChange"]): GroupRootRow {
    const { added, ...row } = change;
    if (row.batchNo !== this.lastBatch + 1) throw new Error(`group ${row.groupId} has a gap at batch ${row.batchNo}`);
    if (added.length === 0) throw new Error(`group ${row.groupId} has an empty batch ${row.batchNo}`);
    let previous: string | undefined;
    for (const member of added) {
      if ((previous !== undefined && member <= previous) || this.commitments.has(member))
        throw new Error(`group ${row.groupId} has duplicate or out-of-order commitments in batch ${row.batchNo}`);
      this.commitments.add(member);
      previous = member;
    }
    this.tree.addMembers(added.map((member) => BigInt(member)));
    this.lastBatch = row.batchNo;
    const root = this.tree.root.toString();
    const size = this.tree.size;
    if (row.root !== root || row.size !== size)
      throw new Error(`group ${row.groupId} batch ${row.batchNo} root or size disagrees with its commitments`);
    return { ...row, root, size };
  }

  has(commitment: string): boolean {
    return this.commitments.has(commitment);
  }
}

/** The kinds whose records are entries of a hash chain. */
export type ChainedKind = "retiredLog" | "log" | "signatureLog";

export function deriveLogHash(previous: Uint8Array, entry: ArchiveEntry<ChainedKind>): Promise<Uint8Array> {
  switch (entry.kind) {
    case "retiredLog":
    case "log":
      return chainHash(LABELS.transparencyLog, previous, utf8(entry.record.payload));
    case "signatureLog":
      return chainHash(LABELS.submissionsLog, previous, entry.record.ciphertextHash);
  }
}
