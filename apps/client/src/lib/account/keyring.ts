// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Keyring writes: signed with the key derived from the master key, naming the revision they were built on. */
import {
  decryptKeyring,
  encryptKeyring,
  fromBase64Url,
  toBase64Url,
  type Keyring,
  type KeyringWriteBody,
} from "@petitions/crypto";
import { decodeAnswer, get, put, retryOnCode } from "../site/api.ts";
import { deviceId, findDeviceSlot, slotCount, claimDeviceSlot } from "./slots.ts";
import { keyringWriteKeyInWorker, signKeyringWriteInWorker } from "../site/layered-keys-worker-client.ts";
import { LockedError, cacheUnlocked, refreshDeviceCopy, type UnlockedAccount } from "./device.ts";

const MAX_ATTEMPTS = 8;
const CONFLICT = ["keyring-conflict"];

/** The site's keyring for the signed-in account; `encryptedKeyring` is null while the account has none yet. */
export async function currentKeyring(): Promise<{ encryptedKeyring: string | null; revision: number }> {
  return get<{ encryptedKeyring: string | null; revision: number }>("/api/account/keyring");
}

/**
 * One keyring write, signed with the key derived from the master key (revision 0 creates, and registers
 * that key). The site accepts no keyring change without it, so a session cookie alone cannot replace the
 * keyring or a wrap. Returns the keyring's new revision, as the site names it.
 */
export async function putKeyring(
  amk: Uint8Array,
  accountId: string,
  write: Omit<KeyringWriteBody, "accountId" | "writePublicKey">,
): Promise<number> {
  const writeKey =
    write.revision === 0 ? { writePublicKey: toBase64Url(await keyringWriteKeyInWorker(amk, accountId)) } : {};
  const writeSignature = toBase64Url(await signKeyringWriteInWorker(amk, { accountId, ...write, ...writeKey }));
  const answer = await put("/api/account/keyring", { ...write, ...writeKey, writeSignature });
  // Done only when the site names the keyring's new revision.
  return decodeAnswer(answer, (fields) =>
    Number.isSafeInteger(fields["revision"]) && (fields["revision"] as number) > 0
      ? (fields["revision"] as number)
      : undefined,
  );
}

/**
 * Adds (or replaces) one passkey's wrap. Idempotent, so a conflict simply retries on the newer revision.
 * Returns the revision it wrote.
 */
export async function putPasskeyWrap(
  amk: Uint8Array,
  accountId: string,
  wrap: { credentialId: string; wrapped: Uint8Array },
  revision?: number,
): Promise<number> {
  return retryOnCode(CONFLICT, MAX_ATTEMPTS, async (retry) =>
    putKeyring(amk, accountId, {
      // After a conflict, the given revision is stale.
      revision: (retry ? undefined : revision) ?? (await currentKeyring()).revision,
      passkeyWraps: { [wrap.credentialId]: toBase64Url(wrap.wrapped) },
    }),
  );
}

/** The revision of the keyring each unlocked state holds, once a write here gave it one. */
const heldRevision = new WeakMap<UnlockedAccount, number>();

/**
 * Changes the keyring contents: `change` is applied to the latest keyring from the site, never to a cached copy, so a
 * key added on another device is not lost; the tab and the device copy keep the later revision's keyring. `change` runs
 * again on a freshly read keyring after every conflict, so it must be synchronous and give the same result each time.
 * It returns the keyring to write, which it may change in place.
 */
export async function updateKeyring(unlocked: UnlockedAccount, change: (keyring: Keyring) => Keyring): Promise<void> {
  await retryOnCode(CONFLICT, MAX_ATTEMPTS, async () => {
    const current = await currentKeyring();
    if (!current.encryptedKeyring) throw new LockedError("no keyring");
    const latest = await decryptKeyring(unlocked.amk, unlocked.accountId, fromBase64Url(current.encryptedKeyring));
    // The identity is made once per account; a keyring with another one is never written over it.
    if (latest.identitySecret !== unlocked.keyring.identitySecret) throw new LockedError("identity changed");
    const keyring = change(latest);
    const revision = await putKeyring(unlocked.amk, unlocked.accountId, {
      revision: current.revision,
      encryptedKeyring: toBase64Url(await encryptKeyring(unlocked.amk, unlocked.accountId, keyring)),
    });
    if (revision > (heldRevision.get(unlocked) ?? 0)) {
      heldRevision.set(unlocked, revision);
      unlocked.keyring = keyring;
      await cacheUnlocked(unlocked);
    }
    await refreshDeviceCopy({ ...unlocked, keyring }, revision);
  });
}

/**
 * Takes this device's allowance slot in the keyring if it has none, alongside a sign-in or recovery
 * (already identified). A failure leaves the device on the email route; it is tried again next time.
 */
export async function claimSlot(unlocked: UnlockedAccount): Promise<void> {
  if (slotCount() === 0) return;
  const device = await deviceId();
  if (findDeviceSlot(unlocked.keyring, device) !== undefined) return;
  await updateKeyring(unlocked, (keyring) => {
    claimDeviceSlot(keyring, device, slotCount(), Date.now());
    return keyring;
  }).catch(() => undefined);
}
