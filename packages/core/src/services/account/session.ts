// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What verified a signed-in user, and the questions the account's writes ask of it: does it still stand,
 * is it recent. The cookie that carries a session is the server's (`security/session.ts`).
 */
import { toBase64Url } from "@petitions/crypto/primitives";
import type { CoreContext } from "../../context.ts";
import { minutesFrom } from "../../dates.ts";
import type { ErrorCode } from "../../errors.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, type Result } from "../../result.ts";

/**
 * What verified the user. A recovery session carries the public key its code proved, so rotating the code
 * revokes it; removing a passkey revokes the sessions it verified.
 */
export type SessionVerifier =
  { kind: "passkey"; credentialId: string } | { kind: "recovery"; recoveryPublicKey: string };

export interface Session {
  accountId: string;
  userVerifiedAt: Date;
  expiresAt: Date;
  verifiedWith: SessionVerifier;
}

/**
 * Whether what verified the session still stands: its passkey still belongs to the account (removal revokes
 * it), or the recovery code it used is still the account's (rotation revokes it).
 */
export async function isSessionVerifierCurrent(
  storage: Pick<StorageOperations, "getCredential" | "getKeyring">,
  session: Session,
): Promise<boolean> {
  const verifier = session.verifiedWith;
  if (verifier.kind === "recovery") {
    const current = (await storage.getKeyring(session.accountId))?.recovery.publicKey;
    return current !== undefined && verifier.recoveryPublicKey === toBase64Url(current);
  }
  return (await storage.getCredential(verifier.credentialId))?.accountId === session.accountId;
}

/** Whether the account's recovery code verified the session, and so is named by it: a new code needs a new cookie. */
export const verifiedByRecoveryCode = (session: Session) => session.verifiedWith.kind === "recovery";

/**
 * Locks the session's account for the rest of the transaction, then returns whether its verifier still stands. The
 * check at request start is not enough for a change to the passkeys or keyring: a passkey removed on another device
 * meanwhile must not still authorize one. Removal takes the same lock, so it is seen here or waits.
 */
export async function lockVerifiedAccount(transaction: StorageOperations, session: Session): Promise<boolean> {
  return (
    Boolean(await transaction.lockAccount(session.accountId)) && (await isSessionVerifierCurrent(transaction, session))
  );
}

/**
 * Runs a write the session authorizes, under the account lock once its verifier still stands; a refusal
 * rolls it back.
 */
export function verifiedAccountTransaction<T, E extends ErrorCode = never>(
  context: Pick<CoreContext, "storage">,
  session: Session,
  write: (transaction: StorageOperations) => Promise<Result<T, E>>,
): Promise<Result<T, E | "session-needed">> {
  return context.storage.transaction(async (transaction) =>
    (await lockVerifiedAccount(transaction, session)) ? write(transaction) : err("session-needed" as const),
  );
}

/** Whether the user was verified within the last `minutes` (the step-up window). */
export function isFresh(session: Session | undefined, now: Date, minutes: number): session is Session {
  if (!session) return false;
  return session.userVerifiedAt <= now && now <= minutesFrom(session.userVerifiedAt, minutes);
}

/** The session, when its user was verified within the site's step-up window (`freshSessionMinutes`). */
export function freshSession(
  session: Session | undefined,
  { clock, config }: Pick<CoreContext, "clock" | "config">,
): Session | undefined {
  return isFresh(session, clock.now(), config.windows.freshSessionMinutes) ? session : undefined;
}
