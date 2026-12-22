// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An administrator's action confirmed with a passkey: one prompt bound to the whole request. Every such action takes
 * the same steps in this order:
 *
 * 1. An exact retry (same nonce, same request) gets the recorded result before its passkey answer is looked at: the
 *    authenticator's counter has moved on, so that answer would no longer verify.
 * 2. The assertion must verify over the action's challenge, and be the active administrator's.
 * 3. The action runs and uses the challenge up inside its own write transaction (`claim`), so they commit together and
 *    a refused action leaves nothing behind; a failed assertion never reaches this step. The claim also checks that
 *    the passkey and the role still stand (`signerStands`).
 */
import { canonicalBytes, sha256 } from "@petitions/crypto/primitives";
import type { ChallengePurpose } from "../../challenge-purpose.ts";
import type { CoreContext } from "../../context.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import { consumeChallenge } from "../site/challenges.ts";
import { isActiveAdministrator } from "./administrator.ts";

/** Uses the challenge up in this transaction; false when it is used, expired or unknown, or its passkey no longer stands. */
export type ChallengeClaim = (
  transaction: Pick<StorageOperations, "consumeChallenge" | SignerLookups>,
) => Promise<boolean>;

type SignerLookups = "lockAccount" | "getCredential" | "getAdministrator";

/** In which role a passkey signed an action: as the petition's author, or as the site's administrator. */
export type SignerRole = "author" | "administrator";

/**
 * Whether the passkey that signed an action still stands, asked inside the action's write transaction. The
 * account is locked: a passkey removal takes the same lock, so one that committed first is seen here and a
 * later one waits. Replacing the administrator removes its passkeys under that lock too.
 */
export async function signerStands(
  transaction: Pick<StorageOperations, SignerLookups>,
  signer: { accountId: string; credentialId: string },
  role: SignerRole,
): Promise<boolean> {
  if (!(await transaction.lockAccount(signer.accountId))) return false;
  if ((await transaction.getCredential(signer.credentialId))?.accountId !== signer.accountId) return false;
  return role === "author" || isActiveAdministrator({ storage: transaction }, signer.accountId);
}

type SignedActionRefusal = "assertion-invalid" | "not-administrator" | "challenge-invalid";

/** What the action runs with once the administrator's passkey answer has verified. */
export interface AdministratorSignature {
  accountId: string;
  credentialId: string;
  /** The verified assertion, as JSON, kept with the action as its evidence. */
  evidence: string;
  /** What a recorded action keeps so that an exact retry finds it (see `adminRequestHash`). */
  nonceHash: Uint8Array;
  requestHash: Uint8Array;
  claim: ChallengeClaim;
}

interface SignedAdminAction<R, T, E> {
  purpose: ChallengePurpose;
  nonce: Uint8Array;
  assertion: unknown;
  /** Everything the passkey signs besides the nonce. */
  request: R;
  challenge(request: R, nonce: Uint8Array): Promise<Uint8Array>;
  /** The result recorded for this very request, for an exact retry; absent for an action that keeps none. */
  recorded?(hashes: { nonceHash: Uint8Array; requestHash: Uint8Array }): Promise<T | undefined>;
  /** Must call `claim` in its write transaction before it succeeds. */
  run(signature: AdministratorSignature): Promise<Result<T, E>>;
}

/** What makes a request the same request again: the hash of everything its passkey signs besides the nonce. */
export function adminRequestHash(request: unknown): Promise<Uint8Array> {
  return sha256(canonicalBytes(request));
}

/**
 * Runs `action` once its passkey assertion verifies as the active administrator's; refuses with a `SignedActionRefusal`
 * when it does not.
 */
export async function signedAdminAction<R, T, E = never>(
  context: CoreContext,
  action: SignedAdminAction<R, T, E>,
): Promise<Result<T, E | SignedActionRefusal>> {
  const nonceHash = await sha256(action.nonce);
  const requestHash = await adminRequestHash(action.request);
  const recorded = await action.recorded?.({ nonceHash, requestHash });
  if (recorded !== undefined) return ok(recorded);
  const verified = await context.assertions.verifyAssertion(
    action.assertion,
    await action.challenge(action.request, action.nonce),
  );
  if (!verified.ok) return err("assertion-invalid");
  if (!(await isActiveAdministrator(context, verified.value.accountId))) return err("not-administrator");
  let claimed = false;
  const result = await action.run({
    accountId: verified.value.accountId,
    credentialId: verified.value.credentialId,
    evidence: JSON.stringify(verified.value.evidence),
    nonceHash,
    requestHash,
    claim: async (transaction) => {
      claimed = true;
      return (
        (await signerStands(transaction, verified.value, "administrator")) &&
        consumeChallenge({ clock: context.clock, storage: transaction }, action.nonce, action.purpose)
      );
    },
  });
  // An action that succeeded without using its challenge up could be run again with the same answer.
  if (result.ok && !claimed) throw new Error("a signed administrator action must claim its challenge");
  return result;
}
