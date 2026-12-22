// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { utf8 } from "@petitions/crypto/primitives";
import type { CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import { freshSession, verifiedAccountTransaction, type Session } from "./session.ts";

/** What the site keeps of a deleted account: a keyed hash of its id, so the id is never made again (`registerPasskey`). */
export const deletedAccountTombstone = (context: Pick<CoreContext, "secretBox">, accountId: string) =>
  context.secretBox.mac("deleted-account", utf8(accountId));

export type DeleteAccountError = "session-stale" | "administrator-account" | "session-needed";

/** Deletes the session's own account, with everything it holds, and leaves its tombstone in the same transaction. */
export async function deleteOwnAccount(
  context: CoreContext,
  session: Session,
): Promise<Result<void, DeleteAccountError>> {
  if (!freshSession(session, context)) return err("session-stale");
  // Only the operator's command manages the administrator account.
  if ((await context.storage.getAdministrator())?.accountId === session.accountId) return err("administrator-account");
  const tombstone = await deletedAccountTombstone(context, session.accountId);
  return verifiedAccountTransaction(context, session, async (transaction) => {
    await transaction.insertDeletedAccount(tombstone);
    return ok(await transaction.deleteAccount(session.accountId));
  });
}
