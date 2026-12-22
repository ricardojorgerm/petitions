// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The one administrator account. The operator's command creates it with a server-made keyring and prints a recovery
 * code, which works once and only for a restricted handoff: the browser adds a passkey and replaces the recovery code,
 * and one transaction installs the new recovery verifier, drops every other passkey and ends the printed code. Only
 * then is the role usable. The account never authors and holds no signing identity.
 */
import { bytesEqual } from "@petitions/crypto/primitives";
import { err, ok, type Result } from "../../result.ts";
import type { AdministratorRow, RecoveryKeys } from "../../rows.ts";
import type { StorageOperations } from "../../ports.ts";
import { expiryAfter, today, type CoreContext } from "../../context.ts";

/** How long a printed code stays usable if nobody completes the handoff. */
export const ADMINISTRATOR_SETUP_HOURS = 24;

export interface AdministratorMaterial {
  accountId: string;
  /** For a new account only: the WebAuthn user handle. */
  userHandle: Uint8Array;
  encryptedKeyring: Uint8Array;
  recovery: RecoveryKeys;
  writePublicKey: Uint8Array;
}

/**
 * Creates the administrator account, or gives the existing one a new keyring and recovery code: every
 * passkey is removed (their wraps hold the old key) and every session ends, since sessions are checked
 * against the stored credential or recovery key. The role is unusable until the handoff.
 */
export async function installAdministratorRecovery(
  context: Pick<CoreContext, "storage" | "clock" | "config" | "settings">,
  material: AdministratorMaterial,
): Promise<{ created: boolean }> {
  const day = today(context);
  const setupExpiresAt = expiryAfter(context, ADMINISTRATOR_SETUP_HOURS * 60);
  return context.storage.transaction(async (transaction) => {
    const existing = await transaction.lockAdministrator();
    if (existing && existing.accountId !== material.accountId) throw new Error("administrator account mismatch");
    if (!existing) {
      await transaction.insertAccount({ id: material.accountId, userHandle: material.userHandle, createdDay: day });
      const created = await transaction.createKeyring({
        accountId: material.accountId,
        encryptedKeyring: material.encryptedKeyring,
        passkeyWraps: {},
        recovery: material.recovery,
        writePublicKey: material.writePublicKey,
        updatedDay: day,
        revision: 1,
      });
      if (!created.ok) throw new Error(`administrator keyring: ${created.reason}`);
    } else {
      await transaction.lockAccount(material.accountId);
      for (const credential of await transaction.listCredentials(material.accountId)) {
        await transaction.removePasskeyWrap(material.accountId, credential.id, day);
        await transaction.deleteCredential(credential.id);
      }
      const keyring = await transaction.getKeyring(material.accountId);
      if (!keyring) throw new Error("administrator keyring missing");
      const updated = await transaction.updateKeyring(material.accountId, keyring.revision, {
        encryptedKeyring: material.encryptedKeyring,
        recovery: material.recovery,
        writePublicKey: material.writePublicKey,
        day,
      });
      if (!updated.ok) throw new Error(`administrator keyring: ${updated.reason}`);
    }
    await transaction.putAdministrator({ accountId: material.accountId, setupPending: true, setupExpiresAt });
    return { created: !existing };
  });
}

/** True only for the administrator account after its handoff. */
export async function isActiveAdministrator(
  context: { storage: Pick<StorageOperations, "getAdministrator"> },
  accountId: string,
): Promise<boolean> {
  const administrator = await context.storage.getAdministrator();
  return administrator?.accountId === accountId && !administrator.setupPending;
}

/** True while the administrator account waits for its handoff: its printed code is replaced only through that. */
export async function administratorSetupPending(
  context: { storage: Pick<StorageOperations, "getAdministrator"> },
  accountId: string,
): Promise<boolean> {
  const administrator = await context.storage.getAdministrator();
  return administrator?.accountId === accountId && administrator.setupPending;
}

/** Whether the printed recovery code expired unused. */
function setupExpired(administrator: AdministratorRow, now: Date): boolean {
  return (
    administrator.setupPending &&
    administrator.setupExpiresAt !== null &&
    administrator.setupExpiresAt.getTime() <= now.getTime()
  );
}

/** Whether a recovery sign-in to this account must be refused: the printed code expired unused. */
export async function administratorSetupExpired(context: CoreContext, accountId: string): Promise<boolean> {
  const administrator = await context.storage.getAdministrator();
  return administrator?.accountId === accountId && setupExpired(administrator, context.clock.now());
}

export type HandoffError = "not-administrator" | "setup-done" | "setup-expired" | "keyring-conflict";

export interface HandoffRequest {
  accountId: string;
  /** The passkey the handoff session was verified with: the only one kept. */
  credentialId: string;
  /** The keyring revision the browser built on. */
  revision: number;
  recovery: RecoveryKeys;
}

/**
 * Completes the handoff in one transaction. A repeat after a lost answer (same new recovery key) returns
 * success; a second claim after the first completed is refused.
 */
export async function completeAdministratorHandoff(
  context: CoreContext,
  request: HandoffRequest,
): Promise<Result<void, HandoffError>> {
  const day = today(context);
  return context.storage.transaction(async (transaction) => {
    const administrator = await transaction.lockAdministrator();
    if (administrator?.accountId !== request.accountId) return err("not-administrator" as const);
    const keyring = await transaction.getKeyring(request.accountId);
    if (!administrator.setupPending)
      return keyring && bytesEqual(keyring.recovery.publicKey, request.recovery.publicKey)
        ? ok(undefined)
        : err("setup-done" as const);
    if (setupExpired(administrator, context.clock.now())) return err("setup-expired" as const);
    await transaction.lockAccount(request.accountId);
    const credentials = await transaction.listCredentials(request.accountId);
    if (!credentials.some((credential) => credential.id === request.credentialId))
      return err("not-administrator" as const);
    const updated = await transaction.updateKeyring(request.accountId, request.revision, {
      recovery: request.recovery,
      day,
    });
    if (!updated.ok) return err("keyring-conflict" as const);
    // One winner: any passkey added by another claim of the same printed code goes.
    for (const credential of credentials.filter((credential) => credential.id !== request.credentialId)) {
      await transaction.removePasskeyWrap(request.accountId, credential.id, day);
      await transaction.deleteCredential(credential.id);
    }
    await transaction.putAdministrator({ accountId: request.accountId, setupPending: false, setupExpiresAt: null });
    return ok(undefined);
  });
}
