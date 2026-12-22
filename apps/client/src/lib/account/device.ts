// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * This device's hold on the account: the unlocked state, its per-tab sealed cache, the device's copy of the keyring and
 * wraps, the master key kept while a passkey cannot unlock without it, and signing out.
 */
import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  canonicalBytes,
  decryptKeyring,
  deriveKek,
  encryptKeyring,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
  unwrapAccountMasterKey,
  wrapAccountMasterKey,
  LABELS,
  randomBytes,
  type Keyring,
} from "@petitions/crypto";
import { get, post } from "../site/api.ts";
import { getAssertion } from "./webauthn.ts";
import {
  deviceTable,
  forgetAccountRecords,
  isAny,
  isNumber,
  isObject,
  isString,
  shaped,
} from "../site/device-tables.ts";
import { forgetAuthored } from "./authored.ts";
import { markSession } from "../site/session-mark.ts";

export interface KeyringSnapshot {
  accountId: string;
  credentialId: string;
  credentialPublicKey: string | null;
  encryptedKeyring: string | null;
  wrap: string | null;
  revision: number;
}

/**
 * What an unlock holds the account with, in the kinds of the site's session verifier: a passkey (with its public
 * key, when the site gave one), or the recovery code until a passkey is added on this device (`addThisDevice`).
 */
export type UnlockedWith =
  { kind: "passkey"; credentialId: string; credentialPublicKey: string | null } | { kind: "recovery" };

/** The passkey a keyring snapshot was read with. */
export function passkeyOf(snapshot: KeyringSnapshot): UnlockedWith {
  return { kind: "passkey", credentialId: snapshot.credentialId, credentialPublicKey: snapshot.credentialPublicKey };
}

export interface UnlockedAccount {
  accountId: string;
  unlockedWith: UnlockedWith;
  amk: Uint8Array;
  keyring: Keyring;
  /**
   * Whether this passkey has a PRF wrap of the master key, whichever key opened this unlock. false when the
   * passkey has no PRF: the keyring then lives on this device and in the recovery code.
   */
  prfWrapped: boolean;
}

export class LockedError extends Error {}

const SESSION_ENTRY = "petitions-unlock";
const UNLOCK_LIFETIME = 15 * 60_000;
interface SessionKey {
  key: CryptoKey;
  expiresAt: number;
}
/** Each tab's key for its sealed unlock (sessionStorage holds the record's id), shared so sign-out reaches all. */
export const sessionKeys = /* @__PURE__ */ deviceTable<SessionKey>({
  prefix: "session-key:",
  sealed: false,
  decode: (stored) => shaped<SessionKey>(stored, { key: isObject, expiresAt: isNumber }),
  scope: "device",
  expiresAt: (envelope) => envelope.expiresAt,
});
const sessionCurrent = (envelope: SessionKey | undefined): envelope is SessionKey =>
  !!envelope?.key && envelope.expiresAt > Date.now();
/**
 * Signing out deletes every tab's session key (they share IndexedDB), so another tab's sealed unlock in
 * its sessionStorage can no longer be opened, whatever page it is on. Open tabs with the account code
 * also hear it here and clear that leftover at once; the message itself is not stored anywhere.
 */
const signOutChannel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("petitions-sign-out");
signOutChannel?.addEventListener("message", () => void forgetUnlocked().catch(() => undefined));
/** Runs `listener` whenever another tab signs this device out. */
export const onSignOutElsewhere = (listener: () => void) => signOutChannel?.addEventListener("message", listener);
/** The master key kept on this device while a passkey cannot unlock it by itself (base64url), by account. */
export const localMasterKeys = /* @__PURE__ */ deviceTable<string>({
  prefix: "amk:",
  sealed: true,
  decode: (stored) => (typeof stored === "string" ? stored : undefined),
  scope: "account",
});

/** A passkey of an account. */
type AccountPasskey = { accountId: string; credentialId: string };

/** The master key wrapped for `passkey`, under the key its PRF output derives. */
export const wrapForPasskey = async (amk: Uint8Array, passkey: AccountPasskey, prfOutput: Uint8Array) =>
  wrapAccountMasterKey(await deriveKek(prfOutput, passkey.accountId), amk, passkey.accountId, {
    kind: "passkey",
    credentialId: passkey.credentialId,
  });

/**
 * The master key, opened with the passkey's wrap when it gave its PRF output, else with the one this device keeps;
 * undefined when neither is there.
 */
export async function openMasterKey(
  passkey: AccountPasskey,
  wrap: string | null | undefined,
  prfOutput: Uint8Array | undefined,
): Promise<Uint8Array | undefined> {
  const { accountId, credentialId } = passkey;
  if (wrap && prfOutput)
    return unwrapAccountMasterKey(await deriveKek(prfOutput, accountId), fromBase64Url(wrap), accountId, {
      kind: "passkey",
      credentialId,
    });
  const local = await localMasterKeys.get(accountId);
  return local ? fromBase64Url(local) : undefined;
}

/**
 * What the account page keeps of the site's answers at an identified moment, by `<accountId>:<name>`: the value and
 * when.
 */
export const accountViews = /* @__PURE__ */ deviceTable<{ value: unknown; at: number }>({
  prefix: "account-view:",
  sealed: true,
  decode: (stored) => shaped<{ value: unknown; at: number }>(stored, { value: isAny, at: isNumber }),
  scope: "account",
});

/**
 * This tab's unlocks are numbered: every sign-out (here, or heard from another tab) starts a new number, and an
 * unlocked state is kept in the tab's cache only while it holds the current one. An operation that began before
 * the sign-out (a keyring write whose answer was still on its way) cannot then make the tab unlocked again.
 */
let unlockGeneration = 0;
const generationOf = new WeakMap<UnlockedAccount, number>();
/** Marks a state just unlocked (a sign-in, a recovery, the cache) as this tab's current one. */
export function heldNow<T extends UnlockedAccount>(unlocked: T): T {
  generationOf.set(unlocked, unlockGeneration);
  return unlocked;
}

/**
 * Per-tab cache: the unlocked state sealed under a non-extractable key; the blob lives in sessionStorage.
 * Nothing is kept for a state unlocked before the tab's last sign-out.
 */
export async function cacheUnlocked(unlocked: UnlockedAccount): Promise<void> {
  if (!generationOf.has(unlocked)) heldNow(unlocked);
  try {
    const keyId = sessionStorage.getItem(`${SESSION_ENTRY}-key`) ?? crypto.randomUUID();
    const fresh = {
      key: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      expiresAt: Date.now() + UNLOCK_LIFETIME,
    };
    // Under the record's lock, so the sweep cannot delete a key written in place of an expired one.
    const envelope = (await sessionKeys.update(keyId, (current) => (sessionCurrent(current) ? current : fresh)))!;
    const body = { ...unlocked, amk: toBase64Url(unlocked.amk) };
    const sealed = await aeadEncrypt(
      envelope.key,
      canonicalBytes(body),
      additionalData(LABELS.holding, sessionKeys.key(keyId)),
    );
    // Checked after the waits above, so a sign-out during them leaves nothing kept.
    if (generationOf.get(unlocked) !== unlockGeneration) return;
    sessionStorage.setItem(`${SESSION_ENTRY}-key`, keyId);
    sessionStorage.setItem(SESSION_ENTRY, toBase64Url(sealed));
    accountChanged();
  } catch {
    // Private mode or storage disabled: the user will be asked again on the next page.
  }
}
/** Tells the page's header that this tab's unlock came or went (the server's static/theme.js listens). */
const accountChanged = () => {
  if (typeof document !== "undefined") document.dispatchEvent(new Event("petitions-account"));
};

/**
 * The account this tab holds unlocked, or `undefined` when none is kept, a sign-out ended it, or it cannot be opened.
 */
export async function cachedUnlocked(): Promise<UnlockedAccount | undefined> {
  try {
    const keyId = sessionStorage.getItem(`${SESSION_ENTRY}-key`);
    const sealed = sessionStorage.getItem(SESSION_ENTRY);
    if (!keyId || !sealed) return undefined;
    const envelope = await sessionKeys.get(keyId);
    if (!sessionCurrent(envelope)) {
      await forgetUnlocked();
      return undefined;
    }
    const body = JSON.parse(
      fromUtf8(
        await aeadDecrypt(envelope.key, fromBase64Url(sealed), additionalData(LABELS.holding, sessionKeys.key(keyId))),
      ),
    ) as Omit<UnlockedAccount, "amk"> & { amk: string };
    return heldNow({ ...body, amk: fromBase64Url(body.amk) });
  } catch {
    return undefined;
  }
}

export async function forgetUnlocked(): Promise<void> {
  // First, before any wait: a state unlocked until now is no longer this tab's.
  unlockGeneration++;
  const keyId = sessionStorage.getItem(`${SESSION_ENTRY}-key`);
  sessionStorage.removeItem(SESSION_ENTRY);
  sessionStorage.removeItem(`${SESSION_ENTRY}-key`);
  if (keyId) await sessionKeys.delete(keyId).catch(() => undefined);
  accountChanged();
}

/**
 * The master key stays on this device only while some passkey of the account cannot unlock it by itself
 * (no PRF wrap yet, or a passkey without PRF). Once every passkey has its wrap it is removed, so the
 * browser profile holds nothing that opens the account without a passkey prompt. A failure keeps it and
 * is retried at the next sign-in or sign-out.
 */
export async function dropDeviceKeyIfUnneeded(): Promise<void> {
  try {
    if ((await localMasterKeys.list()).length === 0) return;
    const { accountId, credentials } = await listPasskeys();
    if (credentials.length > 0 && credentials.every((credential) => credential.hasWrap))
      await localMasterKeys.delete(accountId);
  } catch {
    // The key stays available if cleanup fails. The next sign-in retries cleanup.
  }
}

/**
 * The device's own copy of the account: the encrypted keyring and the passkey wraps, which open only with a
 * passkey (or the master key this device already keeps without PRF). With it the signing page unlocks with one
 * passkey prompt and no request to the site.
 */
interface DeviceKeyringCopy {
  accountId: string;
  encryptedKeyring: string;
  /** The site's revision of that keyring: a write acknowledged earlier never replaces a later one. */
  revision: number;
  /** credentialId → its PRF wrap, or null for a passkey this device opens with its local master key. */
  wraps: Record<string, string | null>;
  credentialPublicKeys: Record<string, string | null>;
}
/**
 * The device's copies, by account. Every read-then-write of one is an `update`, under the record's lock shared
 * by the browser's tabs: a whole copy written from an older read would drop the passkey wrap another tab had
 * just added.
 */
export const deviceCopies = /* @__PURE__ */ deviceTable<DeviceKeyringCopy>({
  prefix: "device-account:",
  sealed: true,
  decode: (stored) =>
    shaped<DeviceKeyringCopy>(stored, {
      accountId: isString,
      encryptedKeyring: isString,
      revision: isNumber,
      wraps: isObject,
      credentialPublicKeys: isObject,
    }),
  scope: "account",
});

/**
 * Keeps this passkey's wrap in the device's copy, and the keyring when `revision` (the site's, for the keyring
 * `unlocked` holds) is at least the copy's. Without a revision (a keyring read some time ago) the keyring is kept
 * only when the copy has none, at revision 0, so any write that names its revision replaces it.
 */
export async function rememberOnDevice(
  unlocked: UnlockedAccount,
  wrap: string | null,
  revision?: number,
): Promise<void> {
  if (unlocked.unlockedWith.kind !== "passkey") return;
  // Ask the browser to keep this site's data: evicted storage turns later signatures into email ones.
  void navigator.storage?.persist?.().catch(() => false);
  const { credentialId, credentialPublicKey } = unlocked.unlockedWith;
  const encryptedKeyring = toBase64Url(await encryptKeyring(unlocked.amk, unlocked.accountId, unlocked.keyring));
  await deviceCopies
    .update(unlocked.accountId, (stored) => {
      const copy = stored ?? {
        accountId: unlocked.accountId,
        encryptedKeyring: "",
        revision: -1,
        wraps: {},
        credentialPublicKeys: {},
      };
      // The wraps are merged whatever the keyring's age: a passkey's wrap does not depend on it.
      const newer = revision === undefined ? copy.encryptedKeyring === "" : revision >= copy.revision;
      return {
        ...copy,
        ...(newer ? { encryptedKeyring, revision: revision ?? 0 } : {}),
        wraps: { ...copy.wraps, [credentialId]: wrap ?? copy.wraps[credentialId] ?? null },
        credentialPublicKeys: { ...copy.credentialPublicKeys, [credentialId]: credentialPublicKey },
      };
    })
    .catch(() => undefined);
}

/**
 * After a keyring write the site acknowledged at `revision`, the device's own copy (if it has one) gets the same
 * keyring, keeping its wraps: a later unlock on the device sees what the site has, such as the slot a sign-in
 * just took. Unless the copy already holds a later revision: two writes' answers can arrive in either order.
 */
export async function refreshDeviceCopy(unlocked: UnlockedAccount, revision: number): Promise<void> {
  const encryptedKeyring = toBase64Url(await encryptKeyring(unlocked.amk, unlocked.accountId, unlocked.keyring));
  await deviceCopies
    .update(unlocked.accountId, (copy) =>
      !copy || revision < copy.revision ? copy : { ...copy, encryptedKeyring, revision },
    )
    .catch(() => undefined);
}

/** Ends every tab's unlock on this device: their keys go, and open tabs are told at once (see signOutChannel). */
async function clearCachedUnlocks(): Promise<void> {
  const keys = await sessionKeys.list().catch(() => []);
  await sessionKeys.deleteMany(keys.map((entry) => entry.id)).catch(() => undefined);
  signOutChannel?.postMessage("signed-out");
}

/** Clears account records across tabs. With `unlocked`, also clears records identified by key. */
export async function forgetOnDevice(accountId: string, unlocked?: UnlockedAccount): Promise<void> {
  await forgetAccountRecords({
    accountId,
    ...(unlocked ? { identitySecret: unlocked.keyring.identitySecret, amk: unlocked.amk } : {}),
  });
  forgetAuthored();
  await clearCachedUnlocks();
}

/** Whether this device holds a copy of some account, so it can unlock without the site. */
export async function hasDeviceCopy(): Promise<boolean> {
  return (await deviceCopies.list().catch(() => [])).length > 0;
}

/**
 * Unlocks from the device's copy: one passkey prompt with a challenge this browser chooses, nothing sent
 * to the site. Undefined when the device holds no copy, or none the passkey used opens: the page then signs in.
 */
export async function unlockOnDevice(rpId: string): Promise<UnlockedAccount | undefined> {
  const copies = (await deviceCopies.list().catch(() => [])).map((item) => item.value);
  if (copies.length === 0) return undefined;
  const assertion = await getAssertion(
    randomBytes(32),
    rpId,
    copies.flatMap((copy) => Object.keys(copy.wraps)),
    { prf: true },
  );
  try {
    const credentialId = assertion.response.id;
    const copy = copies.find((candidate) => credentialId in candidate.wraps);
    if (!copy) return undefined;
    const wrap = copy.wraps[credentialId];
    const amk = await openMasterKey({ accountId: copy.accountId, credentialId }, wrap, assertion.prfOutput);
    if (!amk) return undefined;
    const unlocked: UnlockedAccount = heldNow({
      accountId: copy.accountId,
      unlockedWith: {
        kind: "passkey",
        credentialId,
        credentialPublicKey: copy.credentialPublicKeys[credentialId] ?? null,
      },
      amk,
      keyring: await decryptKeyring(amk, copy.accountId, fromBase64Url(copy.encryptedKeyring)),
      prfWrapped: Boolean(wrap),
    });
    await cacheUnlocked(unlocked);
    return unlocked;
  } finally {
    // The PRF output opens the master key: once used, it is not kept.
    assertion.prfOutput?.fill(0);
  }
}

/** The account's passkeys as the site lists them. */
export interface PasskeyInfo {
  id: string;
  createdDay: string;
  prfCapable: boolean;
  hasWrap: boolean;
}

export async function listPasskeys(): Promise<{ accountId: string; credentials: PasskeyInfo[] }> {
  return get<{ accountId: string; credentials: PasskeyInfo[] }>("/api/account");
}

export async function signOut(): Promise<void> {
  await dropDeviceKeyIfUnneeded();
  await forgetUnlocked();
  await clearCachedUnlocks();
  forgetAuthored();
  await post("/api/auth/logout", {});
  // Only once the site has answered: a sign-out that did not reach it leaves the session, and the header says so.
  markSession(null);
}
