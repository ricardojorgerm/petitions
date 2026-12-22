// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The account's receipts as this device keeps them, sealed under the account key, and the check-in that carries changes
 * to the vault.
 */
import { DAY } from "@petitions/core/constants";
import { pick } from "../../../protocol/decode.ts";
import { decryptBlob, encryptBlob, fromBase64Url, toBase64Url } from "@petitions/crypto";
import {
  type DeviceTable,
  dayStartMs,
  deviceTable,
  isArray,
  isLiteral,
  isNumber,
  isString,
  shaped,
} from "../../site/device-tables.ts";
import { noteSignature, hasSignaturePrivacyWindowElapsed } from "../../site/identified.ts";
import { storeSavedDetails, updateVault } from "../../account/vault.ts";
import type { UnlockedAccount } from "../../account/index.ts";
import { ATTEMPTS_LOCK, attemptsWriter } from "../../site/locks.ts";
import type { GuestReceipt } from "../guest-receipts.ts";

/**
 * started: written at the authenticated step, nothing known yet; unknown: sent, no answer;
 * awaiting-email: the email request went out; received: the site accepted the signature.
 */
export type ReceiptStatus = "started" | "unknown" | "awaiting-email" | "received";

export interface Receipt {
  walletTicketKey?: string;
  accountId: string;
  petitionId: string;
  slug: string;
  title: string;
  versionHash: string;
  /** H(ciphertext), the reference code on the delivery list and in the public submissions log. */
  ciphertextHash: string;
  day: string;
  /** "allowance": a ticket from this device's weekly allowance. */
  route: "email" | "allowance";
  status: ReceiptStatus;
  /** The exact submission body is stored on this device, so the attempt can be re-sent unchanged. */
  hasRetry?: true;
  /**
   * A signature made here without an account, taken over by the account: its withdrawal secret `w`
   * (base64url), kept until `expiresAt` like the guest's own receipt rather than for the usual week.
   */
  guest?: { secret: string; expiresAt: number };
}

/**
 * Takes over a signature made on this browser without an account (a guest receipt, opened with its mailbox's
 * key): sealed under the account key as one of this device's receipts, it reaches the vault at the next
 * check-in like any other, and the account's repeat check covers it. It keeps the guest's lifetime.
 */
export async function adoptGuestReceipt(
  unlocked: UnlockedAccount,
  guest: GuestReceipt,
  expiresAt: number,
): Promise<void> {
  const receipt: Receipt = {
    accountId: unlocked.accountId,
    petitionId: guest.petitionId,
    slug: guest.slug,
    title: guest.title,
    versionHash: guest.versionHash,
    ciphertextHash: guest.ciphertextHash,
    day: guest.day,
    route: "email",
    status: "received",
    guest: { secret: guest.secret, expiresAt },
  };
  await deviceEnvelopes.put(crypto.randomUUID(), await sealReceiptCapsule(unlocked, receipt));
}

export const RECEIPT_DAYS = 7;
const LOCAL_HISTORY = "petitions/device-history/v1";
export const historyDeadline = (receipt: Receipt) =>
  receipt.guest?.expiresAt ?? dayStartMs(receipt.day) + (receipt.status === "received" ? RECEIPT_DAYS : 3) * DAY;
const retained = (receipt: Receipt) =>
  Number.isFinite(historyDeadline(receipt)) && Date.now() < historyDeadline(receipt);
export interface ReceiptCapsule {
  accountId: string;
  data: string;
  expiresAt: number;
}
/**
 * Received signatures remembered without the account key, under random ids so none is named: sealed under it
 * by the signing page. Each goes with its account, or when its time is up.
 */
export const deviceEnvelopes = /* @__PURE__ */ deviceTable<ReceiptCapsule>({
  prefix: "private-envelope:",
  sealed: true,
  decode: (stored) => shaped<ReceiptCapsule>(stored, { accountId: isString, data: isString, expiresAt: isNumber }),
  scope: "account",
  expiresAt: (capsule) => capsule.expiresAt,
  ownedBy: (capsule, account) => capsule.accountId === account.accountId,
});
/** Prepared while unlocked: an email confirmation can retain this without retaining the account key. */
export async function sealReceiptCapsule(unlocked: UnlockedAccount, receipt: Receipt): Promise<ReceiptCapsule> {
  return {
    accountId: unlocked.accountId,
    expiresAt: historyDeadline(receipt),
    data: toBase64Url(
      await encryptBlob(unlocked.amk, LOCAL_HISTORY, unlocked.accountId, projectReceiptMetadata(receipt)),
    ),
  };
}
/** The device's own note that the site accepted a signature; merged into the vault at the next check-in. */
export async function rememberReceiptOnDevice(capsule: ReceiptCapsule): Promise<void> {
  await noteSignature();
  if (capsule.expiresAt > Date.now()) await deviceEnvelopes.put(crypto.randomUUID(), capsule);
}

/** The account's receipts kept without its key, by their ids in `deviceEnvelopes`. */
async function receiptEnvelopes(unlocked: UnlockedAccount): Promise<{ id: string; value: Receipt }[]> {
  const result: { id: string; value: Receipt }[] = [];
  for (const item of await deviceEnvelopes.list()) {
    if (item.value.accountId !== unlocked.accountId) continue;
    const receipt = await decryptBlob<Receipt>(
      unlocked.amk,
      LOCAL_HISTORY,
      unlocked.accountId,
      fromBase64Url(item.value.data),
    );
    if (retained(receipt)) result.push({ id: item.id, value: receipt });
    else await deviceEnvelopes.delete(item.id);
  }
  return result;
}

const rank: Record<ReceiptStatus, number> = { started: 0, unknown: 1, "awaiting-email": 1, received: 2 };

/** What the encrypted history keeps of a receipt: its metadata, never a full petition text. */
const RECEIPT_FIELDS = [
  "accountId",
  "petitionId",
  "slug",
  "title",
  "versionHash",
  "ciphertextHash",
  "day",
  "route",
  "status",
  "hasRetry",
  "walletTicketKey",
  "guest",
] as const satisfies readonly (keyof Receipt)[];
export const projectReceiptMetadata = (receipt: Receipt): Receipt => pick(receipt, RECEIPT_FIELDS);

/**
 * The receipts of `stored` with `incoming` on top: a later status wins, and on a tie the incoming copy, which
 * is this device's newer change (a retry body kept after a check-in copied the attempt to the vault, say).
 */
function merge(stored: readonly Receipt[], incoming: readonly Receipt[]): Receipt[] {
  const byHash = new Map(stored.map((receipt) => [receipt.ciphertextHash, receipt]));
  for (const receipt of incoming) {
    const existing = byHash.get(receipt.ciphertextHash);
    if (!existing || rank[receipt.status] >= rank[existing.status]) byHash.set(receipt.ciphertextHash, receipt);
  }
  return [...byHash.values()].map(projectReceiptMetadata);
}

/**
 * Attempts live on the device first: the signing page makes no identified request, so an attempt, its exact body and
 * its outcome are written here and reach the vault at the account's next check-in. By account the device keeps
 * `attemptHistories` (changes not yet in the vault, a removed attempt as a marker so the check-in removes it there
 * too), `vaultCopies` (the vault's receipts as last read) and `lastBackups` (when the check-in last ran).
 */
type LocalAttempt = Receipt & { removed?: true };

/** A history: each entry sealed under the account key with its own expiry; one of another shape has none. */
interface PrivateHistory {
  version: 1;
  entries: unknown[];
}
type HistoryEntry = { data: string; expiresAt: number };
const liveEntry = (entry: unknown, now: number): entry is HistoryEntry =>
  (shaped<HistoryEntry>(entry, { data: isString, expiresAt: isNumber })?.expiresAt ?? 0) > now;
/** A history by account, written under the attempts' lock; the sweep takes its expired entries out. */
const historyTable = (prefix: string) =>
  deviceTable<PrivateHistory>({
    prefix,
    sealed: true,
    decode: (stored) => shaped<PrivateHistory>(stored, { version: isLiteral(1), entries: isArray }),
    scope: "account",
    lock: ATTEMPTS_LOCK,
    prune: (history, now) => {
      const entries = history.entries.filter((entry) => liveEntry(entry, now));
      if (entries.length === history.entries.length) return history;
      return entries.length ? { ...history, entries } : undefined;
    },
  });
export const attemptHistories = historyTable("attempts:");
export const vaultCopies = historyTable("vault-receipts:");
export const lastBackups = /* @__PURE__ */ deviceTable<number>({
  prefix: "last-backup:",
  sealed: true,
  decode: (stored) => (typeof stored === "number" ? stored : undefined),
  scope: "account",
});

export async function writeHistory(
  unlocked: UnlockedAccount,
  table: DeviceTable<PrivateHistory>,
  receipts: readonly Receipt[],
): Promise<void> {
  const live = receipts.filter(retained);
  if (!live.length) {
    await table.delete(unlocked.accountId);
    return;
  }
  const entries = await Promise.all(
    live.map(async (receipt) => ({
      expiresAt: historyDeadline(receipt),
      data: toBase64Url(await encryptBlob(unlocked.amk, LOCAL_HISTORY, unlocked.accountId, receipt, 512)),
    })),
  );
  await table.put(unlocked.accountId, { version: 1, entries });
}
async function readHistory<T extends Receipt>(
  unlocked: UnlockedAccount,
  table: DeviceTable<PrivateHistory>,
): Promise<T[]> {
  const stored = await table.get(unlocked.accountId);
  if (!stored) return [];
  const now = Date.now();
  // Each entry on its own: one that does not open is left out, and never stops the others being read.
  const receipts = await Promise.all(
    stored.entries
      .filter((entry) => liveEntry(entry, now))
      .map((entry) =>
        decryptBlob<T>(unlocked.amk, LOCAL_HISTORY, unlocked.accountId, fromBase64Url(entry.data)).catch(
          () => undefined,
        ),
      ),
  );
  // Reading never writes: expired entries are left for the next write here and for the privacy sweep, which both hold
  // the writers' lock.
  return receipts.filter((receipt) => receipt && retained(receipt)) as T[];
}
export const localAttempts = (unlocked: UnlockedAccount) => readHistory<LocalAttempt>(unlocked, attemptHistories);
const vaultCopy = (unlocked: UnlockedAccount) => readHistory<Receipt>(unlocked, vaultCopies);

/** What this device knows the account signed, without asking the site: the vault copy with its changes on top. */
export async function knownReceipts(unlocked: UnlockedAccount): Promise<Receipt[]> {
  const local = await localAttempts(unlocked);
  const removed = new Set(local.filter((receipt) => receipt.removed).map((receipt) => receipt.ciphertextHash));
  const envelopes = (await receiptEnvelopes(unlocked)).map((item) => item.value);
  return merge(
    (await vaultCopy(unlocked)).filter((receipt) => !removed.has(receipt.ciphertextHash)),
    [...envelopes, ...local.filter((receipt) => !receipt.removed)],
  );
}

/** When this device last backed up its receipts to the account (the check-in), if ever. */
export const lastBackup = (unlocked: UnlockedAccount) => lastBackups.get(unlocked.accountId);

/**
 * The check-in's receipts part: merges this device's attempts into the vault (removals included, never a
 * received one) and refreshes the device's copy. Retry bodies are not copied: they stay on the device that
 * made them. An identified request: call it only alongside one that happens anyway, or on request.
 */
export async function syncReceipts(unlocked: UnlockedAccount): Promise<Receipt[]> {
  return attemptsWriter(async () => {
    const local = await localAttempts(unlocked);
    const envelopes = await receiptEnvelopes(unlocked);
    const removed = new Set(local.filter((receipt) => receipt.removed).map((receipt) => receipt.ciphertextHash));
    const merged =
      (await updateVault(unlocked, RECEIPTS, (stored) => {
        const kept = (stored ?? [])
          .filter((receipt) => receipt.status === "received" || retained(receipt))
          .filter((receipt) => !removed.has(receipt.ciphertextHash) || receipt.status === "received")
          // A received signature stays in the vault; a guest's withdrawal secret goes when its time is up.
          .map(({ guest, ...receipt }) => (guest && guest.expiresAt > Date.now() ? { ...receipt, guest } : receipt));
        const next = merge(kept, [
          ...envelopes.map((item) => item.value),
          ...local.filter((receipt) => !receipt.removed).map(({ removed: _marker, ...receipt }) => receipt),
        ]);
        return JSON.stringify(next) === JSON.stringify(stored ?? []) ? undefined : next;
      })) ?? [];
    await writeHistory(unlocked, vaultCopies, merged);
    await attemptHistories.delete(unlocked.accountId);
    await deviceEnvelopes.deleteMany(envelopes.map((item) => item.id));
    await lastBackups.put(unlocked.accountId, Date.now());
    await storeSavedDetails(unlocked);
    return merged;
  });
}

/**
 * The account check-in: only alongside an identified request that happens anyway, and
 * only once this device has been quiet for the window since its last signature. Otherwise nothing is sent
 * and the device's own knowledge is returned.
 */
export async function checkIn(unlocked: UnlockedAccount, windowHours: number): Promise<Receipt[]> {
  if (!(await hasSignaturePrivacyWindowElapsed(windowHours))) return knownReceipts(unlocked);
  return syncReceipts(unlocked);
}

const RECEIPTS = "receipts";

declare module "../../account/vault.ts" {
  interface VaultRecords {
    /** The account's receipts, merged by the check-in. */
    receipts: Receipt[];
  }
}
