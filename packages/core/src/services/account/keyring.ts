// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The account's keyring: ciphertext the server cannot read, written only with the account's write key and only on the
 * revision the browser read, so two devices never silently overwrite each other. The server enforces the structure it
 * can see: a passkey wrap must belong to a current passkey, and the recovery wrap changes only with the recovery key.
 */
import { z } from "zod";
import { fromBase64Url, verifyKeyringWrite, type KeyringWriteBody } from "@petitions/crypto";
import { today, type CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import type { KeyringWrite, RecoveryKeys } from "../../rows.ts";
import { accountSignature, written } from "../../schemas.ts";
import { administratorSetupPending } from "../administration/administrator.ts";
import { freshSession, verifiedAccountTransaction, type Session } from "./session.ts";

/**
 * Fields stay base64url strings until the write signature is checked: it covers exactly what was sent. The
 * creating write (revision 0) states the account's write key and signs with it; every later write is signed
 * with that key.
 */
const createSchema = z.object({
  revision: z.literal(0),
  ...written.keyring,
  writeSignature: accountSignature,
});
export const keyringWriteSchema = z.union([
  createSchema,
  z.object({
    revision: z.number().int().positive(),
    ...z.object(written.keyring).omit({ writePublicKey: true }).partial().shape,
    writeSignature: accountSignature,
  }),
]);
type KeyringWriteRequest = z.infer<typeof keyringWriteSchema>;
type CreateRequest = z.infer<typeof createSchema>;
type UpdateRequest = Exclude<KeyringWriteRequest, CreateRequest>;
const creates = (request: KeyringWriteRequest): request is CreateRequest => request.revision === 0;

export const recoveryKeys = (sent: z.infer<typeof written.keyring.recovery>): RecoveryKeys => ({
  wrap: sent.wrap,
  publicKey: fromBase64Url(sent.publicKey),
});

/** Whether the write's signature, by the account's write key, covers the account and every field it sends. */
async function isSigned(accountId: string, request: KeyringWriteRequest, writePublicKey: Uint8Array) {
  const { writeSignature, ...signed } = request;
  // A field not sent is absent from the parsed request, as from what was signed.
  const payload = { accountId, ...signed } as KeyringWriteBody;
  return verifyKeyringWrite(writePublicKey, payload, fromBase64Url(writeSignature));
}

/** A keyring write as a result: a stale revision answers `conflict`, a wrap for no current passkey is invalid. */
const keyringOutcome = <C extends "keyring-exists" | "keyring-conflict">(
  write: KeyringWrite,
  conflict: C,
): Result<number, C | "keyring-invalid"> =>
  write.ok ? ok(write.revision) : err(write.reason === "conflict" ? conflict : "keyring-invalid");

/** The recovery code changes only on a fresh session, and the administrator's printed code only through the handoff. */
async function mayChangeRecovery(
  context: CoreContext,
  session: Session,
): Promise<Result<void, "session-stale" | "setup-pending">> {
  if (!freshSession(session, context)) return err("session-stale");
  return (await administratorSetupPending(context, session.accountId)) ? err("setup-pending") : ok(undefined);
}

export type KeyringWriteError =
  | "session-stale"
  | "session-needed"
  | "setup-pending"
  | "keyring-exists"
  | "keyring-conflict"
  | "keyring-unsigned"
  | "keyring-invalid";

/** `newRecovery`: the recovery code the write set, which a session verified by the code it replaced must follow. */
export interface KeyringWritten {
  revision: number;
  newRecovery: RecoveryKeys | undefined;
}

export async function writeKeyring(
  context: CoreContext,
  session: Session,
  request: KeyringWriteRequest,
): Promise<Result<KeyringWritten, KeyringWriteError>> {
  return creates(request) ? createKeyring(context, session, request) : updateKeyring(context, session, request);
}

async function createKeyring(context: CoreContext, session: Session, request: CreateRequest) {
  const { accountId } = session;
  const allowed = await mayChangeRecovery(context, session);
  if (!allowed.ok) return allowed;
  if (await context.storage.getKeyring(accountId)) return err("keyring-exists" as const);
  const writePublicKey = fromBase64Url(request.writePublicKey);
  if (!(await isSigned(accountId, request, writePublicKey))) return err("keyring-unsigned" as const);
  // Created once per account: the identity in it never changes afterwards. Under the account lock,
  // so the passkeys its wraps name are still the account's when it commits.
  const created = await verifiedAccountTransaction(context, session, async (transaction) =>
    keyringOutcome(
      await transaction.createKeyring({
        accountId,
        encryptedKeyring: fromBase64Url(request.encryptedKeyring),
        passkeyWraps: request.passkeyWraps,
        recovery: recoveryKeys(request.recovery),
        writePublicKey,
        updatedDay: today(context),
        revision: 1,
      }),
      "keyring-exists",
    ),
  );
  return created.ok ? ok({ revision: created.value, newRecovery: undefined }) : created;
}

async function updateKeyring(context: CoreContext, session: Session, request: UpdateRequest) {
  const { accountId } = session;
  if (request.recovery !== undefined) {
    const allowed = await mayChangeRecovery(context, session);
    if (!allowed.ok) return allowed;
  }
  // The signing key comes from this read, so it must be of the revision the write replaces.
  const stored = await context.storage.getKeyring(accountId);
  if (stored?.revision !== request.revision) return err("keyring-conflict" as const);
  if (!(await isSigned(accountId, request, stored.writePublicKey))) return err("keyring-unsigned" as const);
  const newRecovery = request.recovery && recoveryKeys(request.recovery);
  const change = {
    day: today(context),
    ...(request.encryptedKeyring ? { encryptedKeyring: fromBase64Url(request.encryptedKeyring) } : {}),
    ...(request.passkeyWraps ? { passkeyWraps: request.passkeyWraps } : {}),
    ...(newRecovery ? { recovery: newRecovery } : {}),
  };
  // Conditional on the revision read above.
  const updated = await verifiedAccountTransaction(context, session, async (transaction) =>
    keyringOutcome(await transaction.updateKeyring(accountId, request.revision, change), "keyring-conflict"),
  );
  return updated.ok ? ok({ revision: updated.value, newRecovery }) : updated;
}
