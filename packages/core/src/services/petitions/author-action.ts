// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An author's action on a petition confirmed with a passkey: one prompt bound to the whole request by its challenge.
 * The assertion must verify and be the author's (or, where the action allows it, the administrator's); then one
 * transaction takes the intake lock, checks the passkey still stands (`signerStands`), uses the challenge up and locks
 * the petition before the action runs, so the change and the used challenge commit together. Unlike
 * `signedAdminAction`, none keeps a record for a retry: the same answer again finds its challenge used.
 */
import type { ChallengePurpose } from "../../challenge-purpose.ts";
import type { CoreContext } from "../../context.ts";
import type { Day } from "../../dates.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, type Result } from "../../result.ts";
import type { PetitionRow } from "../../rows.ts";
import { MAX_CHANGES_PER_DAY } from "../../schemas.ts";
import { consumeChallenge } from "../site/challenges.ts";
import { isActiveAdministrator } from "../administration/administrator.ts";
import { type SignerRole, signerStands } from "../administration/signed-action.ts";

/** Whether a petition's public history already holds the most changes of `kind` it takes in `day` (`MAX_CHANGES_PER_DAY`). */
export const changesFull = async (transaction: StorageOperations, petitionId: string, kind: string, day: Day) =>
  (await transaction.countPetitionChanges(petitionId, kind, day)) >= MAX_CHANGES_PER_DAY;

export type AuthorActionRefusal = "assertion-invalid" | "not-author" | "challenge-invalid" | "petition-not-found";

interface AuthorSignature {
  accountId: string;
  /** The verified assertion, as JSON, kept with the change as its evidence. */
  evidence: string;
  role: SignerRole;
}

export async function signedAuthorAction<T, E>(
  context: CoreContext,
  petition: Pick<PetitionRow, "id" | "authorAccountId">,
  signed: {
    purpose: ChallengePurpose;
    nonce: Uint8Array;
    assertion: unknown;
    challenge: Uint8Array;
    /** Whether the administrator may sign this action instead of the author. */
    administratorMaySign?: boolean;
  },
  run: (transaction: StorageOperations, locked: PetitionRow, signature: AuthorSignature) => Promise<Result<T, E>>,
): Promise<Result<T, E | AuthorActionRefusal>> {
  const verified = await context.assertions.verifyAssertion(signed.assertion, signed.challenge);
  if (!verified.ok) return err("assertion-invalid");
  const signer = verified.value;
  const role: SignerRole = signer.accountId === petition.authorAccountId ? "author" : "administrator";
  if (
    role === "administrator" &&
    !(signed.administratorMaySign && (await isActiveAdministrator(context, signer.accountId)))
  )
    return err("not-author");
  const evidence = JSON.stringify(signer.evidence);
  return context.storage.transaction(async (transaction) => {
    await transaction.lockAnonymousIntake();
    if (
      !(await signerStands(transaction, signer, role)) ||
      !(await consumeChallenge({ clock: context.clock, storage: transaction }, signed.nonce, signed.purpose))
    )
      return err("challenge-invalid" as const);
    const locked = await transaction.lockPetition(petition.id, "update");
    if (!locked) return err("petition-not-found" as const);
    return run(transaction, locked, { accountId: signer.accountId, evidence, role });
  });
}
