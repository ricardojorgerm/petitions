// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Vault and draft blobs: opaque ciphertext the account keeps for its devices. */
import { z } from "zod";
import { today, type CoreContext } from "../../context.ts";
import type { BlobKind } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import { MAX_BLOBS_PER_ACCOUNT, written } from "../../schemas.ts";
import { verifiedAccountTransaction, type Session } from "./session.ts";

/** revision: the one read (update), null (create only); drafts are single-writer and may omit it. */
export const blobWriteSchema = z.object({
  ...written.blob,
  revision: z.number().int().positive().nullable().optional(),
});
export type BlobWrite = z.infer<typeof blobWriteSchema> & { kind: BlobKind; id: string };

/** Stores a blob; the answer is its new revision. */
export async function saveBlob(
  context: CoreContext,
  session: Session,
  blob: BlobWrite,
): Promise<Result<number, "blob-invalid" | "blobs-full" | "blob-conflict" | "session-needed">> {
  // Vault blobs are shared by every device of the account: always conditional.
  if (blob.kind === "vault" && blob.revision === undefined) return err("blob-invalid");
  // The account is locked, so the blobs counted here are the ones this write joins.
  return verifiedAccountTransaction(context, session, async (transaction) => {
    const held = await transaction.listBlobIds(blob.kind, session.accountId);
    if (!held.includes(blob.id) && held.length >= MAX_BLOBS_PER_ACCOUNT) return err("blobs-full" as const);
    const revision = await transaction.putBlob(
      blob.kind,
      session.accountId,
      blob.id,
      blob.data,
      today(context),
      blob.revision === undefined ? "any" : blob.revision,
    );
    return revision === undefined ? err("blob-conflict" as const) : ok(revision);
  });
}

export function removeBlob(
  context: CoreContext,
  session: Session,
  kind: BlobKind,
  id: string,
): Promise<Result<void, "session-needed">> {
  return verifiedAccountTransaction(context, session, async (transaction) =>
    ok(await transaction.deleteBlob(kind, session.accountId, id)),
  );
}
