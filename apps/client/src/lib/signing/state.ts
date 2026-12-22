// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The signing lifecycle as this device keeps it. Receipts double as the account's own record of what it signed: the
 * genuine client writes an attempt on the device before anything is sent, and the account's check-in carries it to the
 * vault later, never next to a signature, so each device refuses a second signature on the same petition once it knows
 * of the first. Nothing here is visible to the site. A receipt is a signing *attempt* until its outcome is known:
 * written, with its exact body, before anything is sent. Also kept here: `retryBodies` (an attempt's exact submission
 * body until settled).
 */
import {
  fromBase64Url,
  hmacSha256,
  LABELS,
  toBase64Url,
  toHex,
  utf8,
  decryptBlob,
  encryptBlob,
} from "@petitions/crypto";
import { deviceTable, isNumber, isString, shaped } from "../site/device-tables.ts";
import { noteSignature } from "../site/identified.ts";
import type { UnlockedAccount } from "../account/index.ts";
import { attemptsWriter } from "../site/locks.ts";
import { forgetTicket } from "../membership/allowance.ts";
import { isSubmissionBody, type SubmissionBody } from "../../protocol/submission-body.ts";
import { memberPending, pendingSignatures, type PendingSignature } from "./confirmation.ts";
import {
  attemptHistories,
  projectReceiptMetadata,
  historyDeadline,
  knownReceipts,
  localAttempts,
  writeHistory,
  type Receipt,
} from "./state/receipts.ts";

export {
  adoptGuestReceipt,
  checkIn,
  knownReceipts,
  lastBackup,
  rememberReceiptOnDevice,
  RECEIPT_DAYS,
  sealReceiptCapsule,
  syncReceipts,
  type Receipt,
  type ReceiptCapsule,
  type ReceiptStatus,
} from "./state/receipts.ts";

/** Why a signature was held back unsent: "superseded" by one sent first. */
export type Held = "superseded";

/**
 * An attempt's exact body, by an id keyed under the account's key, so it names no attempt. Told to be the
 * account's only by opening it under that key.
 */
export const retryBodies = /* @__PURE__ */ deviceTable<{ data: string; expiresAt: number }>({
  prefix: "retry-private:",
  sealed: true,
  decode: (stored) => shaped<{ data: string; expiresAt: number }>(stored, { data: isString, expiresAt: isNumber }),
  scope: "account",
  expiresAt: (kept) => kept.expiresAt,
  ownedBy: async (kept, account) =>
    !!account.amk &&
    (await decryptBlob(account.amk, LABELS.vault, account.accountId, fromBase64Url(kept.data)).then(
      () => true,
      () => false,
    )),
});
const RETRY_BODY = async (unlocked: UnlockedAccount, ciphertextHash: string) =>
  toHex(await hmacSha256(unlocked.amk, utf8("device-retry-v1:" + ciphertextHash)));

/** Applies `change` to one known attempt, under the attempts' lock; `undefined` from `change` removes it. */
async function updateAttemptWithWriterLock(
  unlocked: UnlockedAccount,
  ciphertextHash: string,
  change: (receipt: Receipt) => Receipt | undefined,
): Promise<Held | undefined> {
  const current = (await knownReceipts(unlocked)).find((receipt) => receipt.ciphertextHash === ciphertextHash);
  if (!current) return "superseded";
  const next = change(current);
  const others = (await localAttempts(unlocked)).filter((receipt) => receipt.ciphertextHash !== ciphertextHash);
  await writeHistory(unlocked, attemptHistories, [...others, next ?? { ...current, removed: true as const }]);
}

/** An email link waiting on this device, which a claim weighs, and how to mark it replaced (or no longer). */
type Claimant = PendingSignature & { mark(superseded: string | undefined): Promise<void> };
/** Every signature on this device that a claim weighs: the email links waiting. */
async function claimants(): Promise<Claimant[]> {
  return (await pendingSignatures.list()).flatMap(({ id, value }): Claimant[] => {
    const pending = memberPending(value);
    if (!pending) return [];
    const { superseded: _mark, ...rest } = pending;
    return [
      {
        ...pending,
        mark: (superseded) => pendingSignatures.put(id, superseded === undefined ? rest : { ...rest, superseded }),
      },
    ];
  });
}
const sameHash = (stored: string | undefined, hex: string) => {
  try {
    return stored !== undefined && toHex(fromBase64Url(stored)) === hex;
  } catch {
    return false;
  }
};

/**
 * Several signatures of one account on one petition may be open at once (an email link still waiting, a new
 * attempt on the signing page): the first one sent counts.
 * Before sending, under the lock shared by this device's tabs, this holds it back as "superseded" if another
 * one was already sent from this device or this one was replaced, runs `keep` (which records the body, or holds
 * it back), and marks the other waiting ones as replaced by this one, so their links say so. If this one is then
 * refused outright, `releaseReplaced` takes the marks back.
 * It reads only what the email-link page can read too, without unlocking the account.
 */
export async function claimSignature(
  accountId: string,
  petitionId: string,
  ciphertextHash: string,
  keep: () => Promise<Held | undefined>,
): Promise<Held | undefined> {
  return attemptsWriter(async () => {
    const waiting = (await claimants()).filter(
      (item) => item.accountId === accountId && item.petitionId === petitionId,
    );
    const own = waiting.find((item) => sameHash(item.ciphertextHash, ciphertextHash));
    for (const item of waiting)
      if (item === own ? item.superseded : item.body !== undefined) {
        // Replaced by the one sent first: kept unsent, and not proved again, until that one is settled.
        if (own && !own.superseded) await own.mark(toHex(fromBase64Url(item.ciphertextHash)));
        return "superseded";
      }
    const held = await keep();
    if (held) return held;
    for (const item of waiting) if (item !== own && item.body === undefined) await item.mark(ciphertextHash);
    return undefined;
  });
}

/** An attempt removed by a definite refusal never counted, so the waiting ones it replaced may sign again. */
export async function releaseReplaced(accountId: string, ciphertextHash: string): Promise<void> {
  await attemptsWriter(async () => {
    for (const item of await claimants())
      if (item.accountId === accountId && item.superseded === ciphertextHash) await item.mark(undefined);
  });
}

/** Whether a signature on the petition was received, or another one than `ciphertextHash` was sent. */
const signedOrSent = (known: readonly Receipt[], petitionId: string, ciphertextHash: string) =>
  known.some(
    (current) =>
      current.petitionId === petitionId &&
      (current.status === "received" || (current.ciphertextHash !== ciphertextHash && current.hasRetry === true)),
  );

/** Records, before anything is sent, that this account is signing. On this device only. */
export async function startAttempt(unlocked: UnlockedAccount, receipt: Receipt): Promise<Held | undefined> {
  const held = await attemptsWriter(async () => {
    // Another open attempt on this petition does not stop this one (see `claimSignature`); a received
    // or already-sent one does.
    if (signedOrSent(await knownReceipts(unlocked), receipt.petitionId, receipt.ciphertextHash)) return "superseded";
    const others = (await localAttempts(unlocked)).filter(
      (current) => current.ciphertextHash !== receipt.ciphertextHash,
    );
    await writeHistory(unlocked, attemptHistories, [...others, projectReceiptMetadata(receipt)]);
    return undefined;
  });
  if (!held) await noteSignature();
  return held;
}

const forgetRetryBody = async (unlocked: UnlockedAccount, ciphertextHash: string) =>
  retryBodies.delete(await RETRY_BODY(unlocked, ciphertextHash)).catch(() => undefined);

/** Keeps the exact body before it is sent; "superseded" when it must not be sent, and then it is not kept. */
export async function keepRetry(
  unlocked: UnlockedAccount,
  ciphertextHash: string,
  body: SubmissionBody,
  walletTicketKey?: string,
): Promise<Held | undefined> {
  const original = (await knownReceipts(unlocked)).find((receipt) => receipt.ciphertextHash === ciphertextHash);
  if (!original) return "superseded";
  await retryBodies.put(await RETRY_BODY(unlocked, ciphertextHash), {
    data: toBase64Url(await encryptBlob(unlocked.amk, LABELS.vault, unlocked.accountId, body)),
    expiresAt: historyDeadline({ ...original, status: "unknown" }),
  });
  const held = await claimSignature(unlocked.accountId, original.petitionId, ciphertextHash, async () => {
    if (signedOrSent(await knownReceipts(unlocked), original.petitionId, ciphertextHash)) return "superseded";
    return updateAttemptWithWriterLock(unlocked, ciphertextHash, (receipt) => ({
      ...receipt,
      hasRetry: true,
      ...(walletTicketKey ? { walletTicketKey } : {}),
    }));
  }).catch(async (error: unknown) => {
    await forgetRetryBody(unlocked, ciphertextHash);
    throw error;
  });
  if (held) await forgetRetryBody(unlocked, ciphertextHash);
  return held;
}

/** The exact body, if this device kept it. Never asks the site: the signing page sends nothing identified. */
export async function readRetry(unlocked: UnlockedAccount, receipt: Receipt): Promise<SubmissionBody | undefined> {
  const id = await RETRY_BODY(unlocked, receipt.ciphertextHash);
  const stored = await retryBodies.get(id);
  if (!stored) return undefined;
  // Sent back as it was kept, once it reads as a body: the site checks the contents, as it did the first time.
  const body = await decryptBlob<unknown>(unlocked.amk, LABELS.vault, unlocked.accountId, fromBase64Url(stored.data));
  return isSubmissionBody(body) ? body : undefined;
}

export type Settlement = "received" | "removed" | "unknown" | "awaiting-email";

/**
 * Records an attempt's outcome. "removed" never removes a received signature (a fact backed by the
 * public log); "unknown" keeps the retry body so the attempt can be finished later.
 */
export async function settleAttempt(
  unlocked: UnlockedAccount,
  ciphertextHash: string,
  outcome: Settlement,
): Promise<void> {
  let consumed: string | undefined;
  let removed = false;
  // An attempt this device no longer knows was settled elsewhere: nothing to change.
  await attemptsWriter(() =>
    updateAttemptWithWriterLock(unlocked, ciphertextHash, (receipt) => {
      if (outcome === "removed") {
        removed = receipt.status !== "received";
        return removed ? undefined : receipt;
      }
      if (outcome === "received") {
        consumed = receipt.walletTicketKey;
        const { hasRetry: _dropped, walletTicketKey: _key, ...rest } = receipt;
        return { ...rest, status: "received" };
      }
      return receipt.status === "received" ? receipt : { ...receipt, status: outcome };
    }),
  );
  if (consumed) await forgetTicket(consumed).catch(() => undefined);
  if (outcome === "received" || outcome === "removed") await forgetRetryBody(unlocked, ciphertextHash);
  if (removed) await releaseReplaced(unlocked.accountId, ciphertextHash);
}

/**
 * The account's own record for this petition, as this device knows it: the received signature if there
 * is one, otherwise the open attempt. A signature made on another device since its last check-in is not
 * known here.
 */
export async function ownSignature(unlocked: UnlockedAccount, petitionId: string): Promise<Receipt | undefined> {
  const receipts = (await knownReceipts(unlocked)).filter((receipt) => receipt.petitionId === petitionId);
  return receipts.find((receipt) => receipt.status === "received") ?? receipts[0];
}
