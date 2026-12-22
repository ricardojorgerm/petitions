// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The account's passkeys: registering one, adding this device's, removing one, and the step-up a change asks for. */
import { fromBase64Url, loginChallenge, toBase64Url } from "@petitions/crypto";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { ApiError, del, post, retryOnCode } from "../site/api.ts";
import { createPasskey, getAssertion } from "./webauthn.ts";
import {
  listPasskeys,
  localMasterKeys,
  passkeyOf,
  deviceCopies,
  dropDeviceKeyIfUnneeded,
  rememberOnDevice,
  signOut,
  wrapForPasskey,
  type KeyringSnapshot,
  type UnlockedAccount,
} from "./device.ts";
import { putPasskeyWrap } from "./keyring.ts";

type PasskeyRegistrationIntent = "new" | "add";

/**
 * Registers a passkey: `new` for a new account, `add` for the signed-in one. Throws `ApiError` `registration-invalid`
 * when the site answers for the other intent; the PRF output is wiped when the site refuses the registration.
 */
export async function registerPasskey(intent: PasskeyRegistrationIntent): Promise<{
  snapshot: KeyringSnapshot & { isNew: boolean };
  prfOutput: Uint8Array | undefined;
}> {
  const { nonce, options } = await post<{
    nonce: string;
    options: PublicKeyCredentialCreationOptionsJSON;
  }>("/api/auth/register/options", { intent });
  const created = await createPasskey(options);
  try {
    const snapshot = await post<KeyringSnapshot & { isNew: boolean }>("/api/auth/register", {
      intent,
      nonce,
      response: created.response,
      prfEnabled: created.prfEnabled,
    });
    if (snapshot.isNew !== (intent === "new")) throw new ApiError("registration-invalid", "", 400);
    return { snapshot, prfOutput: created.prfOutput };
  } catch (error) {
    // A registration the site refused has no use for the new passkey's PRF output.
    created.prfOutput?.fill(0);
    throw error;
  }
}

/**
 * Step-up: one prompt with a passkey of *this* account (never another one), refreshing the
 * session's verification. `except` leaves out a passkey, for example the one being removed.
 */
export async function refreshPasskeyVerification(
  unlocked: UnlockedAccount,
  rpId: string,
  except?: string,
): Promise<void> {
  const { credentials } = await listPasskeys();
  const allowed = credentials.map((credential) => credential.id).filter((id) => id !== except);
  if (allowed.length === 0) throw new ApiError("credential-last", "", 409);
  const { nonce } = await post<{ nonce: string }>("/api/auth/nonce", { purpose: "login" });
  const assertion = await getAssertion(await loginChallenge(fromBase64Url(nonce)), rpId, allowed);
  const snapshot = await post<KeyringSnapshot>("/api/auth/login", { nonce, response: assertion.response });
  if (snapshot.accountId !== unlocked.accountId) {
    // Cannot happen with allowCredentials restricted to this account; refuse rather than mix accounts.
    await signOut();
    throw new ApiError("session-needed", "", 401);
  }
}

/** Runs `action`; when the site asks for a fresh verification, verifies once and runs it again. */
export async function withStepUp<T>(
  unlocked: UnlockedAccount,
  rpId: string,
  action: () => Promise<T>,
  except?: string,
): Promise<T> {
  return retryOnCode(["session-stale", "credential-in-use"], 2, async (retry) => {
    if (retry) await refreshPasskeyVerification(unlocked, rpId, except);
    return action();
  });
}

/**
 * Adds a passkey on this device to the unlocked account. It wraps the account's existing
 * master key; no key is ever generated here. The site asks for a fresh verification first when
 * the last one is older than a few minutes. Returns whether PRF was available at create().
 */
export async function addThisDevice(
  unlocked: UnlockedAccount,
  rpId: string,
): Promise<{ credentialId: string; prf: boolean }> {
  const { snapshot, prfOutput } = await withStepUp(unlocked, rpId, () => registerPasskey("add"));
  try {
    if (snapshot.accountId !== unlocked.accountId) throw new ApiError("registration-invalid", "", 400);
    await localMasterKeys.put(unlocked.accountId, toBase64Url(unlocked.amk));
    const added = passkeyOf(snapshot);
    // An unlock by recovery code holds the account with the passkey just made from now on.
    if (unlocked.unlockedWith.kind === "recovery") unlocked.unlockedWith = added;
    const addedDevice = { ...unlocked, unlockedWith: added };
    if (!prfOutput) {
      await rememberOnDevice(addedDevice, null);
      return { credentialId: snapshot.credentialId, prf: false };
    }

    const wrapped = await wrapForPasskey(unlocked.amk, snapshot, prfOutput);
    await putPasskeyWrap(unlocked.amk, unlocked.accountId, { credentialId: snapshot.credentialId, wrapped });
    await rememberOnDevice(addedDevice, toBase64Url(wrapped));
    await dropDeviceKeyIfUnneeded();
    return { credentialId: snapshot.credentialId, prf: true };
  } finally {
    prfOutput?.fill(0);
  }
}

/**
 * Removes a passkey. Needs a fresh verification with a *different* passkey (or the recovery
 * code): a passkey never removes itself. A stolen passkey that can still verify its user is full
 * control of the account and can remove the others; the site refuses the last one.
 */
export async function removePasskey(unlocked: UnlockedAccount, rpId: string, credentialId: string): Promise<void> {
  try {
    await withStepUp(
      unlocked,
      rpId,
      () => del(`/api/account/credentials/${encodeURIComponent(credentialId)}`),
      credentialId,
    );
  } catch (error) {
    // No other passkey answered (none on this device, or cancelled): say what is needed instead.
    if (error instanceof ApiError) throw error;
    throw new ApiError("credential-in-use", "", 403);
  }
  // The removed passkey no longer opens this device's copy; a copy no passkey opens goes.
  await deviceCopies
    .update(unlocked.accountId, (copy) => {
      if (!copy) return copy;
      const { [credentialId]: _removed, ...wraps } = copy.wraps;
      return Object.keys(wraps).length > 0 ? { ...copy, wraps } : undefined;
    })
    .catch(() => undefined);
  await dropDeviceKeyIfUnneeded();
}
