// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The device's weekly ticket wallet. Once per epoch this device's slot collects a
 * fixed number of tickets with one anonymous request (a membership proof whose scope is the slot's
 * week and whose message binds the blinded tickets). The tickets stay on this device, encrypted under the
 * account's master key; they are never in the vault. One ticket per signature, tied to its attempt before
 * submitting so an exact retry reuses it.
 */
import { DAY, MAX_PENDING_HOURS, MEMBERS_GROUP, pendingLifetime } from "@petitions/core/constants";
import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  allowanceBatchHash,
  allowanceMessage,
  allowanceScope,
  canonicalBytes,
  fromBase64Url,
  fromUtf8,
  LABELS,
  toBase64Url,
} from "@petitions/crypto";
import { ApiError, post } from "../site/api.ts";
import type { UnlockedAccount } from "../account/index.ts";
import {
  type DeviceRecord,
  dayStartMs,
  deviceTable,
  isArray,
  isBytes,
  isLiteral,
  isNumber,
  isString,
  optional,
  shaped,
} from "../site/device-tables.ts";
import type { BasePageData } from "../site/page.ts";
import { commitmentFor } from "./prover.ts";
import { currentEpochKey, proveMembership } from "./groups.ts";
import { finalizeBlindedTokenInWorker, prepareTicketInWorker } from "../site/signing-worker-client.ts";
import { deviceId, findDeviceSlot } from "../account/slots.ts";
import { exclusive } from "../site/locks.ts";
import { restoreBlinding, storeBlinding, type PreparedTicket, type StoredBlinding } from "../../protocol/ticket.ts";

/** One ticket in the device's wallet for an epoch: its blinding state, then what became of it. */
interface WalletTicket extends StoredBlinding {
  /** The id of the ticket's own record: set in memory once read or written, never stored in the record. */
  storageKey?: string;
  assignedDay?: string;
  signature?: string;
  /** The attempt (ciphertext hash) this ticket is tied to, once chosen for a signature. */
  attempt?: string;
  /** Refused as spent: never offered again. */
  spent?: true;
}

interface Wallet {
  expiresAt?: number;
  epochId: string;
  slot: number;
  /** prepared: the batch is saved before it is sent, so a lost answer is retried exactly. */
  state: "prepared" | "collected" | "refused";
  tickets: WalletTicket[];
}

export type AllowanceCollectionResult = "have" | "collected" | "no-slot" | "refused" | "unavailable";

const aad = (accountId: string, epochId: string) => additionalData(LABELS.wallet, accountId, epochId);

interface StoredWallet extends Omit<Wallet, "tickets"> {
  version: 1;
  /** The ids of its tickets' records. */
  tickets: string[];
}
const TICKET_ID = /^[0-9a-f-]{36}$/;
/** The wallet's list as it opens under the account's key: its tickets are only named when each is a ticket's id. */
function openedWallet(plain: Uint8Array): StoredWallet | undefined {
  const value = shaped<StoredWallet>(JSON.parse(fromUtf8(plain)), {
    version: isLiteral(1),
    epochId: isString,
    slot: isNumber,
    state: isString,
    expiresAt: optional(isNumber),
    tickets: isArray,
  });
  return value?.tickets.every((id) => typeof id === "string" && TICKET_ID.test(id)) ? value : undefined;
}

/** One wallet writer at a time across this device's tabs: the wallets' and tickets' tables take it too. */
const WALLET_LOCK = "petitions-wallet";
const walletWriter = <T>(work: () => Promise<T>) => exclusive(WALLET_LOCK, work);

/** A wallet or ticket record: sealed under the account's key, and when it goes by itself. */
interface SealedItem {
  sealed: Uint8Array;
  expiresAt: number;
}
const sealedItem = {
  sealed: false,
  decode: (stored: unknown) => shaped<SealedItem>(stored, { sealed: isBytes, expiresAt: isNumber }),
  scope: "account",
  expiresAt: (item: SealedItem) => item.expiresAt,
  lock: WALLET_LOCK,
} as const;

/**
 * The tickets, each its own record under a random id: only the wallet that lists them ties them to the account,
 * so they go with it (`wallets`), or when their time is up.
 */
export const walletTickets = /* @__PURE__ */ deviceTable<SealedItem>({
  ...sealedItem,
  prefix: "wallet-item:",
  ownedBy: () => false,
});

/**
 * The wallets, by `<accountId>:<epochId>`, until their last ticket goes. When the account is forgotten on
 * this device, a wallet that opens under its key takes its tickets with it: they are found only through it.
 */
export const wallets = /* @__PURE__ */ deviceTable<SealedItem>({
  ...sealedItem,
  prefix: "wallet:",
  alsoForget: async ({ id, value }, account) => {
    const epochId = id.slice(account.accountId.length + 1);
    if (!account.amk) return [];
    const plain = await aeadDecrypt(account.amk, value.sealed, aad(account.accountId, epochId)).catch(() => undefined);
    const opened = plain && openedWallet(plain);
    return (opened?.tickets ?? []).map((ticket): DeviceRecord => ({ table: walletTickets, id: ticket }));
  },
});
const walletId = (accountId: string, epochId: string) => `${accountId}:${epochId}`;

const ticketAad = (accountId: string, epochId: string, id: string) =>
  additionalData(LABELS.wallet, accountId, epochId, walletTickets.key(id));
async function readWallet(unlocked: UnlockedAccount, epochId: string): Promise<Wallet | undefined> {
  const stored = await wallets.get(walletId(unlocked.accountId, epochId)).catch(() => undefined);
  if (!stored) return undefined;
  try {
    const value = openedWallet(await aeadDecrypt(unlocked.amk, stored.sealed, aad(unlocked.accountId, epochId)));
    if (!value) return undefined;
    const tickets: WalletTicket[] = [];
    for (const id of value.tickets) {
      const item = await walletTickets.get(id);
      if (!item) continue;
      const ticket = shaped<WalletTicket>(
        JSON.parse(fromUtf8(await aeadDecrypt(unlocked.amk, item.sealed, ticketAad(unlocked.accountId, epochId, id)))),
        {
          salt: isString,
          token: isString,
          inverse: isString,
          randomizer: isString,
          blinded: isString,
          storageKey: isLiteral(undefined),
          assignedDay: optional(isString),
          signature: optional(isString),
          attempt: optional(isString),
          spent: optional(isLiteral(true)),
        },
      );
      if (!ticket) throw new Error("invalid ticket");
      tickets.push({ ...ticket, storageKey: id });
    }
    return { ...value, tickets };
  } catch {
    return undefined;
  }
}
async function writeWallet(unlocked: UnlockedAccount, wallet: Wallet): Promise<void> {
  const tickets: string[] = [];
  let lastExpiry = wallet.expiresAt ?? 0;
  for (const ticket of wallet.tickets.filter((ticket) => !ticket.spent)) {
    const id = ticket.storageKey ?? crypto.randomUUID();
    ticket.storageKey = id;
    const { storageKey: _reference, ...record } = ticket;
    const expiresAt = ticket.assignedDay
      ? dayStartMs(ticket.assignedDay) + pendingLifetime(MAX_PENDING_HOURS)
      : (wallet.expiresAt ?? dayStartMs(wallet.epochId) + 7 * DAY);
    await walletTickets.put(id, {
      sealed: await aeadEncrypt(
        unlocked.amk,
        canonicalBytes(record),
        ticketAad(unlocked.accountId, wallet.epochId, id),
      ),
      expiresAt,
    });
    tickets.push(id);
    lastExpiry = Math.max(lastExpiry, expiresAt);
  }
  const metadata: StoredWallet = { ...wallet, version: 1, tickets };
  await wallets.put(walletId(unlocked.accountId, wallet.epochId), {
    sealed: await aeadEncrypt(unlocked.amk, canonicalBytes(metadata), aad(unlocked.accountId, wallet.epochId)),
    expiresAt: lastExpiry,
  });
}

/** A ticket the site took with a signature is spent: its record goes, under the wallet lock. */
export const forgetTicket = async (id: string): Promise<void> => {
  await walletTickets.update(id, () => undefined);
};

const hasSpendableSignature = (ticket: WalletTicket) => ticket.signature !== undefined && !ticket.spent;

/**
 * Collects this slot's tickets for the current epoch if the device has none. Silent: the caller decides
 * what a refusal means (the email route). Never sends anything identified.
 */
export async function collectAllowance(
  unlocked: UnlockedAccount,
  page: Pick<BasePageData, "ticketsPerDevice" | "treeDepth" | "artifacts">,
): Promise<AllowanceCollectionResult> {
  return walletWriter(async () => {
    const epoch = await currentEpochKey();
    const epochPublicKeySpki = epoch?.keys.ticket;
    if (!epoch || !epochPublicKeySpki) return "unavailable";
    let wallet = await readWallet(unlocked, epoch.epochId);
    if (wallet?.state === "collected") return wallet.tickets.some(hasSpendableSignature) ? "have" : "refused";
    if (wallet?.state === "refused") return "refused";
    const slot = findDeviceSlot(unlocked.keyring, await deviceId());
    if (slot === undefined) return "no-slot";
    if (!wallet) {
      const tickets: WalletTicket[] = [];
      for (let index = 0; index < page.ticketsPerDevice; index++) {
        const ticket = await prepareTicketInWorker({ epochId: epoch.epochId, epochPublicKeySpki });
        tickets.push(storeBlinding(ticket));
      }
      wallet = { epochId: epoch.epochId, expiresAt: epoch.issueUntil.getTime(), slot, state: "prepared", tickets };
      await writeWallet(unlocked, wallet);
    }
    const identitySecret = fromBase64Url(unlocked.keyring.identitySecret);
    const blinded = wallet.tickets.map((ticket) => fromBase64Url(ticket.blinded));
    const scope = await allowanceScope(epoch.epochId, wallet.slot);
    const message = await allowanceMessage(epoch.epochId, wallet.slot, await allowanceBatchHash(blinded));
    const commitment = await commitmentFor(identitySecret);
    const proof = await proveMembership(MEMBERS_GROUP, commitment, { identitySecret, scope, message }, page).catch(
      () => undefined,
    );
    if (!proof) return "unavailable";
    let blindSignatures: string[];
    try {
      ({ blindSignatures } = await post<{ blindSignatures: string[] }>(
        "/api/tickets/allowance",
        { epochId: epoch.epochId, slot: wallet.slot, proof, blinded: wallet.tickets.map((ticket) => ticket.blinded) },
        true,
      ));
    } catch (error) {
      // The slot collected another batch this week (a replaced device): email until the next epoch.
      if (error instanceof ApiError && error.code === "allowance-spent") {
        await writeWallet(unlocked, { ...wallet, state: "refused" });
        return "refused";
      }
      return "unavailable";
    }
    const tickets: WalletTicket[] = [];
    for (const [index, ticket] of wallet.tickets.entries()) {
      const signature = await finalizeBlindedTokenInWorker(
        restoreBlinding(epoch.epochId, ticket),
        epochPublicKeySpki,
        fromBase64Url(blindSignatures[index] ?? ""),
      ).catch(() => undefined);
      tickets.push(signature ? { ...ticket, signature: toBase64Url(signature) } : { ...ticket, spent: true });
    }
    // None finished here (the worker failed, say): nothing is written, and the site signs the same batch again.
    if (!tickets.some(hasSpendableSignature)) return "unavailable";
    await writeWallet(unlocked, { ...wallet, state: "collected", tickets });
    return "collected";
  });
}

/**
 * A ticket for this attempt: the one already tied to it (an exact retry), or the next unused one, now tied
 * to it. Undefined when the wallet has none left.
 */
export async function takeTicket(
  unlocked: UnlockedAccount,
  attempt: string,
): Promise<{ ticket: PreparedTicket; signature: Uint8Array; storageKey: string } | undefined> {
  return walletWriter(async () => {
    const epoch = await currentEpochKey();
    if (!epoch) return undefined;
    const wallet = await readWallet(unlocked, epoch.epochId);
    if (wallet?.state !== "collected") return undefined;
    const ticket =
      wallet.tickets.find((candidate) => candidate.attempt === attempt && hasSpendableSignature(candidate)) ??
      wallet.tickets.find((candidate) => candidate.attempt === undefined && hasSpendableSignature(candidate));
    if (!ticket) return undefined;
    ticket.attempt = attempt;
    ticket.assignedDay ??= new Date().toISOString().slice(0, 10);
    await writeWallet(unlocked, wallet);
    return {
      ticket: restoreBlinding(wallet.epochId, ticket),
      signature: fromBase64Url(ticket.signature!),
      storageKey: ticket.storageKey!,
    };
  });
}

/** A `ticket-spent` refusal is definite: that ticket is never offered again. */
export async function dropTicket(unlocked: UnlockedAccount, epochId: string, token: Uint8Array): Promise<void> {
  await walletWriter(async () => {
    const wallet = await readWallet(unlocked, epochId);
    const ticket = wallet?.tickets.find((candidate) => candidate.token === toBase64Url(token));
    if (!wallet || !ticket) return;
    if (ticket.storageKey) await walletTickets.delete(ticket.storageKey);
    wallet.tickets = wallet.tickets.filter((candidate) => candidate !== ticket);
    await writeWallet(unlocked, wallet);
  });
}
