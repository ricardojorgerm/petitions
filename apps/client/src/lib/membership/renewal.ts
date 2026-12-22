// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Moving this device's identity into a renewed group. During a renewal's overlap, on the first unlock of a page that
 * does not sign, a device whose identity is in an older open generation and not the newest signs the move in the
 * background; the same commitment joins the newest generation and nothing names the account or a petition. Which
 * generations exist comes from the verified log, never from the site alone. A full day ("busy") is tried at a later unlock.
 */
import { MEMBERS_GROUP } from "@petitions/core/constants";
import { fromBase64Url } from "@petitions/crypto";
import { ApiError, post } from "../site/api.ts";
import { openGenerations, verifiedLog } from "../site/transparency.ts";
import { commitmentFor, signMigrationFor } from "./prover.ts";
import { inGeneration, keepPrivateView, type PrivateGroupView } from "./groups.ts";

export type MigrationOutcome = "moved" | "not-needed" | "busy";

/**
 * Moves the identity into the newest open generation when it is only in older ones. `not-needed` when there is nothing
 * to move; `busy` when the site's day is full, to try at a later unlock. Any other failure throws.
 */
export async function migrateIfDue(identitySecretText: string, family = MEMBERS_GROUP): Promise<MigrationOutcome> {
  const [newest, ...older] = openGenerations(await verifiedLog(), family);
  if (!newest || older.length === 0) return "not-needed";
  const identitySecret = fromBase64Url(identitySecretText);
  const commitment = await commitmentFor(identitySecret);
  if (await inGeneration(newest, commitment)) return "not-needed";
  let isInOlderGeneration = false;
  for (const groupId of older) isInOlderGeneration ||= await inGeneration(groupId, commitment);
  if (!isInOlderGeneration) return "not-needed";
  const migration = await signMigrationFor(identitySecret, newest);
  try {
    const answer = await post<{ group: PrivateGroupView | null }>(
      "/api/migrations",
      { groupId: newest, commitment, migration },
      true,
    );
    if (answer.group) await keepPrivateView(answer.group);
    return "moved";
  } catch (error) {
    if (error instanceof ApiError && error.code === "busy") return "busy";
    throw error;
  }
}
