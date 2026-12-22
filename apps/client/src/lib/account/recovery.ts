// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The recovery code: making one, replacing it, the administrator's handoff, and recovering an account with it. */
import {
  decryptKeyring,
  fromBase64Url,
  generateRecoveryCode,
  parseRecoveryCode,
  recoveryWrappingKey,
  toBase64Url,
  unwrapAccountMasterKey,
  wrapForRecovery,
  type KeyringRecovery,
} from "@petitions/crypto";
import { ApiError, post } from "../site/api.ts";
import {
  recoveryPublicKeyInWorker,
  recoverySignInWorker,
  signKeyringWriteInWorker,
} from "../site/layered-keys-worker-client.ts";
import { cacheUnlocked, heldNow, signOut, type UnlockedAccount } from "./device.ts";
import { claimSlot, currentKeyring, putKeyring } from "./keyring.ts";
import { addThisDevice, refreshPasskeyVerification, withStepUp } from "./passkeys.ts";

/** A new recovery code, with what the keyring keeps of it: its wrap of the master key and its public key. */
export async function recoveryMaterial(
  amk: Uint8Array,
  accountId: string,
): Promise<{ recoveryCode: string; recovery: KeyringRecovery }> {
  const recoveryCode = generateRecoveryCode();
  const codeBytes = parseRecoveryCode(recoveryCode)!;
  try {
    const wrap = await wrapForRecovery(codeBytes, amk, accountId);
    const publicKey = await recoveryPublicKeyInWorker(codeBytes);
    return { recoveryCode, recovery: { wrap: toBase64Url(wrap), publicKey: toBase64Url(publicKey) } };
  } finally {
    codeBytes.fill(0);
  }
}

/**
 * Replaces the recovery code. Not retried on a conflict: if another device changed the keyring
 * meanwhile, the code shown here might not be the one in force, so the user is asked to try again.
 */
export async function makeNewRecoveryCode(unlocked: UnlockedAccount, rpId: string): Promise<string> {
  const { revision } = await currentKeyring();
  const { recoveryCode, recovery } = await recoveryMaterial(unlocked.amk, unlocked.accountId);
  await withStepUp(unlocked, rpId, () => putKeyring(unlocked.amk, unlocked.accountId, { revision, recovery }));
  return recoveryCode;
}

/** The administrator handoff's request, kept so a retry after a lost answer sends exactly the same. */
export interface AdministratorHandoff {
  code: string;
  body: { revision: number; recovery: KeyringRecovery; writeSignature: string };
}

/**
 * The administrator handoff, after signing in with the printed code (which added a
 * passkey on this device): verifies with that passkey, then replaces the printed code with one made here,
 * signed with the account's write key. The site installs it, keeps only this passkey and opens the role
 * in one step. Send the returned request with `sendAdministratorHandoff`, again if the answer was lost.
 */
export async function prepareAdministratorHandoff(
  unlocked: UnlockedAccount,
  rpId: string,
): Promise<AdministratorHandoff> {
  await refreshPasskeyVerification(unlocked, rpId);
  const { revision } = await currentKeyring();
  const { recoveryCode, recovery } = await recoveryMaterial(unlocked.amk, unlocked.accountId);
  const writeSignature = toBase64Url(
    await signKeyringWriteInWorker(unlocked.amk, { accountId: unlocked.accountId, revision, recovery }),
  );
  return { code: recoveryCode, body: { revision, recovery, writeSignature } };
}

export async function sendAdministratorHandoff(handoff: AdministratorHandoff): Promise<void> {
  await post("/api/account/admin/handoff", handoff.body);
}

/** The site's answer to a recovery sign-in, which also starts a session. */
type RecoverySignIn = { accountId: string; encryptedKeyring: string; recoveryWrap: string };

/** Recovery: proves knowledge of the code with its derived key, unwraps the AMK, then adds a new passkey. */
export async function recoverWithCode(
  code: string,
  rpId: string,
): Promise<{ unlocked: UnlockedAccount; prf: boolean } | "invalid"> {
  const codeBytes = parseRecoveryCode(code);
  if (!codeBytes) return "invalid";
  let wrappingKey: Uint8Array | undefined;
  let amk: Uint8Array | undefined;
  let recovered: RecoverySignIn | undefined;
  try {
    const { nonce } = await post<{ nonce: string }>("/api/auth/recovery/nonce", {});
    const { publicKey, signature } = await recoverySignInWorker(codeBytes, fromBase64Url(nonce));
    try {
      recovered = await post<RecoverySignIn>("/api/auth/recovery", {
        nonce,
        publicKey: toBase64Url(publicKey),
        signature: toBase64Url(signature),
      });
    } catch (error) {
      // A well-formed code the site does not know (mistyped, replaced or expired) gets the same plain answer.
      if (error instanceof ApiError && error.code === "recovery-invalid") return "invalid";
      throw error;
    }
    wrappingKey = await recoveryWrappingKey(codeBytes, recovered.accountId);
    amk = await unwrapAccountMasterKey(wrappingKey, fromBase64Url(recovered.recoveryWrap), recovered.accountId, {
      kind: "recovery",
    });
    const keyring = await decryptKeyring(amk, recovered.accountId, fromBase64Url(recovered.encryptedKeyring));
    const unlocked: UnlockedAccount = heldNow({
      accountId: recovered.accountId,
      unlockedWith: { kind: "recovery" },
      amk,
      keyring,
      prfWrapped: false,
    });
    // The recovery sign-in just verified the user, so no extra step-up prompt is needed.
    const { prf } = await addThisDevice(unlocked, rpId);
    // The passkey just made wraps the key when it can: the page must not say otherwise of this session.
    unlocked.prfWrapped = prf;
    await cacheUnlocked(unlocked);
    await claimSlot(unlocked);
    return { unlocked, prf };
  } catch (error) {
    // A recovery that did not finish (its new passkey cancelled, say) keeps nothing of the key or session it opened.
    amk?.fill(0);
    if (recovered) await signOut().catch(() => undefined);
    throw error;
  } finally {
    codeBytes.fill(0);
    wrappingKey?.fill(0);
  }
}
