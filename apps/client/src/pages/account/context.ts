// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The account page's data, who is signed in, and the device-first cache of what the site said. */
import { errorMessage } from "../../lib/site/api.ts";
import { status } from "../../lib/site/dom.ts";
import { isArray, isBoolean, isObject, isString, nullable, optional, shaped } from "../../lib/site/device-tables.ts";
import { accountViews } from "../../lib/account/device.ts";
import { identifiedRecently, lastIdentifiedAt } from "../../lib/site/identified.ts";
import { readPageData } from "../../lib/site/page.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import type { VaultRecords } from "../../lib/account/vault.ts";

import type { AccountData } from "@petitions/rendering";

export interface ModerationView {
  moderation: { hidden: boolean; signaturesBlocked: boolean; removedOn: string | null };
  actions: { action: string; category: string | null; day: string; note: string; automated?: boolean }[];
  reviewRequests: { day: string; status: string }[];
}

export interface AccountInfo {
  accountId: string;
  userHandle?: string;
  identity?: { name: string; status: string } | null;
  credentials: {
    id: string;
    createdDay: string;
    prfCapable: boolean;
    hasWrap: boolean;
  }[];
  /** The passkey this session was verified with; null after a recovery-code sign-in. */
  verifiedWithPasskey: string | null;
  hasRecovery: boolean;
  profile: {
    handle: string;
    displayName: string;
    bio: string;
    website: string;
    contact?: string;
    contactRelay: boolean;
  } | null;
  petitions: {
    id: string;
    slug: string;
    title: string;
    state: string;
    submissionCount: number;
    moderation?: { hidden: boolean; removedOn: string | null };
  }[];
}

/** The cached answers' checks: a copy that does not have the answer's shape is asked again. */
export const accountInfoView = (value: unknown) =>
  shaped<AccountInfo>(value, {
    accountId: isString,
    userHandle: optional(isString),
    identity: optional(nullable(isObject)),
    credentials: isArray,
    verifiedWithPasskey: nullable(isString),
    hasRecovery: isBoolean,
    profile: nullable(isObject),
    petitions: isArray,
  });
export const moderationView = (value: unknown) =>
  shaped<ModerationView>(value, { moderation: isObject, actions: isArray, reviewRequests: isArray });

export const { data, t } = readPageData<AccountData>();

/**
 * Who is signed in on this page, and how they got here. Other modules read these live bindings; only the
 * setters below change them.
 */
export let unlocked: UnlockedAccount | undefined;
/** A passkey prompt happened on this page (not only a cached unlock from earlier pages). */
export let hasFreshPasskeyAssertion = false;
/** The history was revealed with a passkey on this device alone: nothing identified was sent. */
export let revealedOnDevice = false;
/** The last account answer, so a saved profile name reaches the passkey manager without asking again. */
export let lastAccountInfo: AccountInfo | undefined;
export function setUnlocked(next: UnlockedAccount | undefined): void {
  unlocked = next;
}
export function markFresh(): void {
  hasFreshPasskeyAssertion = true;
}
export function markRevealedOnDevice(): void {
  revealedOnDevice = true;
}
export function setLastAccountInfo(info: AccountInfo): void {
  lastAccountInfo = info;
}

export const report = (error: unknown) => status(errorMessage(error, t), "error");

/** Passkey names live in the encrypted vault, never in plain text on the site. */
export const PASSKEY_NAMES = "passkey-names";
export type PasskeyNames = VaultRecords[typeof PASSKEY_NAMES];
export const passkeyNamesView = (value: unknown): PasskeyNames | undefined =>
  isObject(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => isString(entry[1])))
    : undefined;

/** What the page's parts call back into: they re-read the account, sign in again or show the backup. */
export interface AccountPage {
  refresh(fromSite?: boolean): Promise<void>;
  showUnlockedAccount(next: UnlockedAccount, message?: string): Promise<void>;
  showBackup(): Promise<void>;
}

/**
 * The account page reads from the device: what the site said at the last identified
 * moment is kept sealed on this device. It asks the site again only after a sign-in or a change here, a
 * value the device never had, or when this device made an identified request since the copy (publishing,
 * say) and is still inside the window that request started, so the fetch adds no new identified moment.
 */
export async function readAccountDataWithCache<T>(
  name: string,
  fetch: () => Promise<T>,
  forceSiteRefresh: boolean,
  decode: (value: unknown) => T | undefined,
): Promise<T> {
  const id = `${unlocked!.accountId}:${name}`;
  if (!forceSiteRefresh) {
    const cached = await accountViews.get(id).catch(() => undefined);
    const value = cached && decode(cached.value);
    const identified = await lastIdentifiedAt();
    const stale =
      cached !== undefined && identified !== undefined && identified > cached.at && (await identifiedRecently());
    if (value !== undefined && !stale) return value;
  }
  const value = await fetch();
  await accountViews.put(id, { value, at: Date.now() }).catch(() => undefined);
  return value;
}
