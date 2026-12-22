// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The account keyring in the browser (docs/architecture.md#key-material). Nothing secret leaves the browser: the site
 * stores only wrapped keys and the encrypted keyring. One account, many passkeys: the master key and identity are made
 * once, by `createAccount`; every later passkey wraps that same key (`addThisDevice`). Writes name the keyring revision
 * they were built on and are re-applied on a conflict.
 */
import { deviceId, slotCount, claimDeviceSlot } from "./slots.ts";
import {
  decryptKeyring,
  encryptKeyring,
  fromBase64Url,
  generateAccountMasterKey,
  loginChallenge,
  newKeyring,
  toBase64Url,
} from "@petitions/crypto";
import { ApiError, post } from "../site/api.ts";
import { getAssertion } from "./webauthn.ts";
import { hasUnexpiredSessionMark } from "../site/session-mark.ts";
import {
  LockedError,
  cacheUnlocked,
  cachedUnlocked,
  dropDeviceKeyIfUnneeded,
  forgetUnlocked,
  heldNow,
  localMasterKeys,
  openMasterKey,
  passkeyOf,
  rememberOnDevice,
  wrapForPasskey,
  type KeyringSnapshot,
  type UnlockedAccount,
} from "./device.ts";
import { claimSlot, putKeyring, putPasskeyWrap } from "./keyring.ts";
import { registerPasskey } from "./passkeys.ts";
import { recoveryMaterial } from "./recovery.ts";

export {
  LockedError,
  cachedUnlocked,
  forgetOnDevice,
  forgetUnlocked,
  hasDeviceCopy,
  listPasskeys,
  onSignOutElsewhere,
  signOut,
  unlockOnDevice,
  type KeyringSnapshot,
  type PasskeyInfo,
  type UnlockedAccount,
} from "./device.ts";
export { updateKeyring } from "./keyring.ts";
export { addThisDevice, removePasskey, refreshPasskeyVerification, withStepUp } from "./passkeys.ts";
export {
  makeNewRecoveryCode,
  prepareAdministratorHandoff,
  recoverWithCode,
  sendAdministratorHandoff,
  type AdministratorHandoff,
} from "./recovery.ts";

/** Unlocks after an assertion; completes a pending PRF wrap when this passkey now returns PRF. */
export async function unlockFromSnapshot(
  snapshot: KeyringSnapshot,
  prfOutput: Uint8Array | undefined,
): Promise<UnlockedAccount> {
  if (!snapshot.encryptedKeyring) throw new LockedError("no keyring");
  const amk = await openMasterKey(snapshot, snapshot.wrap, prfOutput);
  if (!amk) throw new LockedError("locked");
  const keyring = await decryptKeyring(amk, snapshot.accountId, fromBase64Url(snapshot.encryptedKeyring));
  const unlocked: UnlockedAccount = heldNow({
    accountId: snapshot.accountId,
    unlockedWith: passkeyOf(snapshot),
    amk,
    keyring,
    // Whether this passkey has a wrap, as on the other unlock paths, whichever key opened it this time.
    prfWrapped: Boolean(snapshot.wrap),
  });
  let deferredWrap: string | undefined;
  // The revision of the keyring this unlock holds: a wrap written here moves it on.
  let revision = snapshot.revision;
  if (!snapshot.wrap && prfOutput) {
    // Deferred wrap: PRF was not returned at create(); finish now, with no extra prompt.
    const wrapped = await wrapForPasskey(amk, snapshot, prfOutput);
    revision = await putPasskeyWrap(
      amk,
      snapshot.accountId,
      { credentialId: snapshot.credentialId, wrapped },
      snapshot.revision,
    );
    deferredWrap = toBase64Url(wrapped);
    unlocked.prfWrapped = true;
  }
  await cacheUnlocked(unlocked);
  await rememberOnDevice(unlocked, snapshot.wrap ?? deferredWrap ?? null, revision);
  // Only once the passkey has opened the key itself: an unlock by the device's key may still need it.
  if (prfOutput) await dropDeviceKeyIfUnneeded();
  return unlocked;
}

/** One prompt: sign in with any passkey on this device, phone (QR) or security key. */
export async function signIn(rpId: string, allowCredentialIds: readonly string[] = []): Promise<UnlockedAccount> {
  const { nonce } = await post<{ nonce: string }>("/api/auth/nonce", {
    purpose: "login",
  });
  const assertion = await getAssertion(await loginChallenge(fromBase64Url(nonce)), rpId, allowCredentialIds, {
    prf: true,
  });
  try {
    const snapshot = await post<KeyringSnapshot>("/api/auth/login", {
      nonce,
      response: assertion.response,
    });
    const unlocked = await unlockFromSnapshot(snapshot, assertion.prfOutput);
    await claimSlot(unlocked);
    return unlocked;
  } finally {
    // The PRF output opens the master key: once used, or on a failed sign-in, it is not kept.
    assertion.prfOutput?.fill(0);
  }
}

export interface NewAccount {
  unlocked: UnlockedAccount;
  recoveryCode: string;
}

/** A new account whose passkey was made but whose first keyring did not reach the site: the next try writes it. */
let unfinished: (() => Promise<NewAccount>) | undefined;

/**
 * A separate, new account. One prompt: create() with PRF. It takes no group place: the identity is
 * admitted only through the email step. Any account this tab was using is signed out first, never extended.
 */
export async function createAccount(): Promise<NewAccount> {
  if (unfinished) return unfinished();
  await forgetUnlocked();
  const { snapshot, prfOutput } = await registerPasskey("new");
  let finish: () => Promise<NewAccount>;
  try {
    // A brand-new account has no keyring; if one exists, never replace it.
    if (snapshot.encryptedKeyring !== null) throw new ApiError("keyring-exists", "", 409);
    const amk = generateAccountMasterKey();
    const keyring = newKeyring();
    claimDeviceSlot(keyring, await deviceId(), slotCount(), Date.now());
    const unlocked: UnlockedAccount = heldNow({
      accountId: snapshot.accountId,
      unlockedWith: passkeyOf(snapshot),
      amk,
      keyring,
      prfWrapped: Boolean(prfOutput),
    });
    const passkeyWraps: Record<string, string> = {};
    if (prfOutput) passkeyWraps[snapshot.credentialId] = toBase64Url(await wrapForPasskey(amk, snapshot, prfOutput));
    // Kept on this device until a PRF wrap exists (or for good, without PRF).
    await localMasterKeys.put(snapshot.accountId, toBase64Url(amk));
    const { recoveryCode, recovery } = await recoveryMaterial(amk, snapshot.accountId);
    const encryptedKeyring = toBase64Url(await encryptKeyring(amk, snapshot.accountId, keyring));
    finish = async () => {
      const revision = await putKeyring(amk, snapshot.accountId, {
        revision: 0,
        encryptedKeyring,
        passkeyWraps,
        recovery,
      });
      unfinished = undefined;
      await cacheUnlocked(unlocked);
      await rememberOnDevice(unlocked, passkeyWraps[snapshot.credentialId] ?? null, revision);
      if (unlocked.prfWrapped) await dropDeviceKeyIfUnneeded();
      return { unlocked, recoveryCode };
    };
  } finally {
    prfOutput?.fill(0);
  }
  unfinished = finish;
  return finish();
}

/**
 * Whether this browser still holds a session for some account (the cookie outlives a tab's unlock). Read from what the
 * browser itself kept, never asked of the site, so the caller sends nothing that carries the session.
 */
export async function accountInThisBrowser(): Promise<boolean> {
  return (await cachedUnlocked()) !== undefined || hasUnexpiredSessionMark();
}
