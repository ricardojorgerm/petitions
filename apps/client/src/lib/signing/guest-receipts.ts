// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Guest receipts: what this browser keeps of a signature made without an account, sealed to the signer's mailbox key
 * `k_m`, which only that mailbox's email links carry. Someone else using this browser sees how many entries there are
 * and when each is forgotten, never what they hold. A receipt holds the withdrawal secret `w` so the signer can
 * withdraw from this browser with an emailed link, and lets the confirmation link see that this mailbox already signed
 * here. While the outcome is unknown ("sending") it also holds the exact submission body for 72 hours, so a retry
 * re-sends it byte for byte; after that only the public log settles it. It is kept longer than other local history,
 * since nothing on the site can restore it: its lifetime is the smallest fixed span covering the time withdrawals are
 * accepted, so the stored expiry tells little about which petition it is for.
 */
import { DAY, MAX_PENDING_HOURS, pendingLifetime } from "@petitions/core/constants";
import { LABELS, decryptBlob, encryptBlob, fromBase64Url, toBase64Url } from "@petitions/crypto";
import { dayStartMs, deviceTable, isNumber, isObject, isString, optional, shaped } from "../site/device-tables.ts";
import type { SubmissionBody } from "../../protocol/submission-body.ts";

interface GuestReceiptFields {
  petitionId: string;
  slug: string;
  title: string;
  /** Hex. */
  versionHash: string;
  day: string;
  /** H(ciphertext), hex: the reference code in the submissions log. */
  ciphertextHash: string;
  /** The withdrawal secret `w`, base64url. */
  secret: string;
  /** The confirmation request this receipt belongs to. */
  pendingId: string;
}

/** Sent, or about to be, with no definite answer yet: the exact body, to re-send byte for byte, until it expires. */
export type SendingGuestReceipt = GuestReceiptFields & { status: "sending"; body?: SubmissionBody };
/** Accepted by the site: the body is no longer kept. */
export type GuestReceipt = SendingGuestReceipt | (GuestReceiptFields & { status: "received" });

export function markGuestReceiptReceived(receipt: GuestReceipt): GuestReceipt {
  if (receipt.status === "received") return receipt;
  const { body: _sent, ...fields } = receipt;
  return { ...fields, status: "received" };
}

/**
 * The lock, across this browser's tabs, under which a mailbox's receipts change once a request about them has
 * left: confirmation holds it until its body has an answer, withdrawal until its notice has one. Where the
 * browser has no Web Locks it covers this page only.
 */
export const GUEST_RECEIPTS_LOCK = "petitions-guest";
/** The receipt's additional data names what sealed it, beside the label. */
const SEALED_BY = "mailbox";
/** Padded to this many bytes, so a receipt's size says little about what it holds. */
const PAD_TO = 2048;
const SPANS_DAYS = [90, 180, 365, 730] as const;

/**
 * When a receipt made on `day` is forgotten: the first fixed span that covers `withdrawalsUntil`, the last day a
 * withdrawal is accepted, to its end; at most 730 days.
 */
export function guestReceiptExpiry(day: string, withdrawalsUntil: string): number {
  const start = dayStartMs(day);
  const needed = (dayStartMs(withdrawalsUntil) - start) / DAY + 1;
  return start + (SPANS_DAYS.find((days) => days >= needed) ?? 730) * DAY;
}

interface StoredReceipt {
  expiresAt: number;
  data: string;
  /** A sending receipt's sealed body, kept 72 hours. */
  body?: { expiresAt: number; data: string };
}
/**
 * The receipts, under random ids, each sealed to its mailbox: kept for no account, until its time is up. Changed
 * under the guests' lock, which the sweep takes too.
 */
export const guestReceipts = /* @__PURE__ */ deviceTable<StoredReceipt>({
  prefix: "guest-receipt:",
  sealed: true,
  decode: (stored) => shaped<StoredReceipt>(stored, { expiresAt: isNumber, data: isString, body: optional(isObject) }),
  scope: "device",
  expiresAt: (stored) => stored.expiresAt,
  prune: (stored, now) =>
    stored.body && stored.body.expiresAt <= now ? { expiresAt: stored.expiresAt, data: stored.data } : stored,
  lock: GUEST_RECEIPTS_LOCK,
});

export interface OpenedGuestReceipt {
  /** Its id in the receipts' table. */
  key: string;
  expiresAt: number;
  receipt: GuestReceipt;
}

/** Every receipt this mailbox key opens; the others on this browser stay sealed. */
export async function openGuestReceipts(mailboxKey: Uint8Array): Promise<OpenedGuestReceipt[]> {
  const open = <T>(data: string) => decryptBlob<T>(mailboxKey, LABELS.guestReceipt, SEALED_BY, fromBase64Url(data));
  const opened: OpenedGuestReceipt[] = [];
  for (const { id: key, value } of await guestReceipts.list()) {
    try {
      const receipt = await open<SendingGuestReceipt>(value.data);
      if ((value.body?.expiresAt ?? 0) > Date.now()) receipt.body = await open<SubmissionBody>(value.body!.data);
      opened.push({ key, expiresAt: value.expiresAt, receipt });
    } catch {
      // Another mailbox's.
    }
  }
  return opened;
}

/**
 * Writes `receipt` under `key` (a new one when none is given) and returns the key; a sending receipt's body is
 * sealed apart and kept 72 hours. Under the guests' lock.
 */
export async function saveGuestReceipt(
  mailboxKey: Uint8Array,
  receipt: GuestReceipt,
  expiresAt: number,
  key: string = crypto.randomUUID(),
): Promise<string> {
  const seal = async (value: unknown) =>
    toBase64Url(await encryptBlob(mailboxKey, LABELS.guestReceipt, SEALED_BY, value, PAD_TO));
  const { body, ...fields } = receipt as SendingGuestReceipt;
  const stored: StoredReceipt = { expiresAt, data: await seal(fields) };
  if (body) stored.body = { expiresAt: Date.now() + pendingLifetime(MAX_PENDING_HOURS), data: await seal(body) };
  await guestReceipts.put(key, stored);
  return key;
}

export const forgetGuestReceipt = (key: string) => guestReceipts.delete(key);

export const holdsGuestReceipts = async () => (await guestReceipts.list()).length > 0;
