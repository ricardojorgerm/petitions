// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The account's public profile: the only readable data an account keeps. */
import { z } from "zod";
import { today, type CoreContext } from "../../context.ts";
import { refusedAs } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import type { AuthorProfileRow } from "../../rows.ts";
import { written } from "../../schemas.ts";
import { verifiedAccountTransaction, type Session } from "./session.ts";

export const profileSchema = z.object(written.profile);

/** The site's own check of a profile before it is kept: the reason it is refused, or nothing. */
export type ProfileValidator = (profile: AuthorProfileRow) => Promise<string | undefined>;

export async function saveProfile(
  context: CoreContext,
  session: Session,
  fields: z.infer<typeof profileSchema>,
  validate: ProfileValidator | undefined,
): Promise<Result<void, "profile-invalid" | "slug-taken" | "session-needed">> {
  const account = await context.storage.getAccount(session.accountId);
  const profile = { ...fields, accountId: session.accountId, memberSince: account?.createdDay ?? today(context) };
  if (await validate?.(profile)) return err("profile-invalid");
  // Another account's handle: its unique key refuses the write.
  return verifiedAccountTransaction(context, session, async (transaction) =>
    ok(await transaction.putProfile(profile)),
  ).catch(refusedAs("slug-taken", "profile-handle"));
}

export function removeProfile(context: CoreContext, session: Session): Promise<Result<void, "session-needed">> {
  return verifiedAccountTransaction(context, session, async (transaction) =>
    ok(await transaction.deleteProfile(session.accountId)),
  );
}
