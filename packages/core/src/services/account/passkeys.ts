// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A passkey's life on an account: made with a new account or added to one, and removed again. A new
 * account's id derives from its first passkey's public key.
 */
import { deriveAccountId, LABELS, labelledHash } from "@petitions/crypto";
import { today, type CoreContext } from "../../context.ts";
import { refusedAs } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import { MAX_CREDENTIALS_PER_ACCOUNT } from "../../schemas.ts";
import type { AccountRow, CredentialRow } from "../../rows.ts";
import { capReached, currentLimits, lockedLimits } from "../site/limits.ts";
import { deletedAccountTombstone } from "./deletion.ts";
import { freshSession, verifiedAccountTransaction, type Session } from "./session.ts";

/** Whose passkey a registration makes: a new account's, or the signed-in account's once its session is fresh. */
export type Registrant = { kind: "new" } | { kind: "add"; session: Session };

/** What a registration's options are made for. */
export type RegistrationTarget = { kind: "new" } | { kind: "add"; account: AccountRow; credentialIds: string[] };

/** A passkey the browser made, as verified: what the site keeps of it. */
export type NewPasskey = Omit<CredentialRow, "accountId" | "createdDay" | "counterAssertion">;

/**
 * The user handle of a new account, derived from its registration challenge so the
 * server keeps no pending state between options and verification.
 */
export async function newUserHandle(challenge: Uint8Array): Promise<Uint8Array> {
  return (await labelledHash(LABELS.userHandle, challenge)).slice(0, 16);
}

/** "new" makes a separate account whatever session the browser holds; "add" needs the account's own fresh session. */
export function registrantFor(
  context: Pick<CoreContext, "clock" | "config">,
  intent: "new" | "add",
  session: Session | undefined,
): Result<Registrant, "session-needed" | "session-stale"> {
  if (intent === "new") return ok({ kind: "new" });
  if (!session) return err("session-needed");
  const fresh = freshSession(session, context);
  return fresh ? ok({ kind: "add", session: fresh }) : err("session-stale");
}

/** Whether a registration may start, and what its options are for: said before the device makes a passkey for nothing. */
export async function openRegistration(
  context: CoreContext,
  registrant: Registrant,
): Promise<Result<RegistrationTarget, "accounts-full" | "session-needed">> {
  const { storage } = context;
  if (registrant.kind === "new") {
    // The administrator's optional cap.
    const { accountsPerDay } = (await currentLimits(context)).values;
    return capReached(accountsPerDay, await storage.countAccountsCreatedOn(today(context)))
      ? err("accounts-full")
      : ok({ kind: "new" });
  }
  const account = await storage.getAccount(registrant.session.accountId);
  if (!account) return err("session-needed");
  const credentials = await storage.listCredentials(account.id);
  return ok({ kind: "add", account, credentialIds: credentials.map((credential) => credential.id) });
}

export type RegistrationError = "registration-invalid" | "accounts-full" | "credentials-full" | "session-needed";

/**
 * Stores a verified passkey: with a new account made for it, or on the signed-in account. `challenge` is the
 * one the passkey answered.
 */
export async function registerPasskey(
  context: CoreContext,
  registrant: Registrant,
  passkey: NewPasskey,
  challenge: Uint8Array,
): Promise<Result<{ accountId: string }, RegistrationError>> {
  if (await context.storage.getCredential(passkey.id)) return err("registration-invalid");
  // The same key or passkey registered twice at once: the second meets the first's unique key, and its
  // whole transaction, the account it made included, rolls back.
  return (
    registrant.kind === "add"
      ? addPasskey(context, registrant.session, passkey)
      : openAccount(context, passkey, challenge)
  ).catch(refusedAs("registration-invalid", "passkey", "recovery-key", "account"));
}

async function addPasskey(context: CoreContext, session: Session, passkey: NewPasskey) {
  return verifiedAccountTransaction(context, session, async (transaction) => {
    if ((await transaction.listCredentials(session.accountId)).length >= MAX_CREDENTIALS_PER_ACCOUNT)
      return err("credentials-full" as const);
    await transaction.insertCredential({ ...passkey, accountId: session.accountId, createdDay: today(context) });
    return ok({ accountId: session.accountId });
  });
}

async function openAccount(context: CoreContext, passkey: NewPasskey, challenge: Uint8Array) {
  const accountId = await deriveAccountId(passkey.publicKey);
  const tombstone = await deletedAccountTombstone(context, accountId);
  // The id derives from a public key, and registration does not prove the key is held: a deleted
  // account's id (an author's is public) must never come back under someone else.
  if (await context.storage.deletedAccountExists(tombstone)) return err("registration-invalid" as const);
  const userHandle = await newUserHandle(challenge);
  const day = today(context);
  return context.storage.transaction(async (transaction) => {
    await transaction.insertAccount({ id: accountId, userHandle, createdDay: day });
    // Checked again after the insert: a deletion that committed since the check above wrote its tombstone
    // in the same transaction as its delete, so it is seen here, and the refusal rolls the new account back.
    if (await transaction.deletedAccountExists(tombstone)) return err("registration-invalid" as const);
    await transaction.insertCredential({ ...passkey, accountId, createdDay: day });
    if ((await currentLimits(context, transaction)).values.accountsPerDay !== null) {
      const { accountsPerDay } = (await lockedLimits(context, transaction)).values;
      if (capReached(accountsPerDay, (await transaction.countAccountsCreatedOn(day)) - 1))
        return err("accounts-full" as const);
    }
    return ok({ accountId });
  });
}

export type RemovePasskeyError =
  "session-stale" | "credential-in-use" | "not-found" | "credential-last" | "session-needed";

/**
 * Removing a passkey needs a fresh verification with a different passkey or the recovery code: a passkey never removes
 * itself. A stolen passkey that can still verify its user can remove the others and replace the recovery code: that is
 * full control of the account. The last passkey is never removed (deleting the account is the way to leave).
 */
export async function removePasskey(
  context: CoreContext,
  session: Session,
  credentialId: string,
): Promise<Result<void, RemovePasskeyError>> {
  if (!freshSession(session, context)) return err("session-stale");
  if (session.verifiedWith.kind === "passkey" && session.verifiedWith.credentialId === credentialId)
    return err("credential-in-use");
  return verifiedAccountTransaction(context, session, async (transaction) => {
    const credentials = await transaction.listCredentials(session.accountId);
    if (!credentials.some((credential) => credential.id === credentialId)) return err("not-found" as const);
    if (credentials.length < 2) return err("credential-last" as const);
    await transaction.deleteCredential(credentialId);
    await transaction.removePasskeyWrap(session.accountId, credentialId, today(context));
    return ok(undefined);
  });
}
