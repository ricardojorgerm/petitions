// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Ticket epochs and their keys (docs/protocol.md#2-blind-signatures-and-keys). Epochs are fixed issuance windows
 * (default 7 days) announced in advance in the transparency log. Redemption is allowed until issuance end plus grace
 * (default 72 h); then the private keys are destroyed and spent rows purged, so the server never learns when a ticket
 * was issued. Each epoch holds one RSA key per purpose (`KEY_PURPOSES`), never shared between purposes (RFC 9474
 * §6.2): a blind signer cannot see what it signs, so only a separate key keeps a signature made for one purpose
 * from being redeemed for another.
 */
import {
  generateTicketKeyPair,
  importTicketPublicKey,
  sha256,
  ticketKeyBits,
  toHex,
  verifyTicket,
} from "@petitions/crypto";
import { epochBounds } from "../../dates.ts";
import type { CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import { KEY_PURPOSES, keyName, keySealLabel, type KeyPurpose } from "../../key-purposes.ts";
import type { EpochKey, TicketKeyRow } from "../../rows.ts";
import { publicPartOf, type PublicEpoch } from "../../public-epochs.ts";
import type { Announcement, AnnouncedWindow } from "../../transparency.ts";
import { queueTransparencyEntry } from "../site/logs.ts";
import { currentLimits } from "../site/limits.ts";

/** A fresh key pair whose private half is sealed for `purpose` and the plaintext wiped. */
async function sealedKeyPair(context: CoreContext, purpose: KeyPurpose, epochId: string): Promise<EpochKey> {
  const keys = await generateTicketKeyPair();
  try {
    return {
      publicKeySpki: keys.publicKeySpki,
      privateKeySealed: await context.secretBox.seal(keys.privateKeyPkcs8, keySealLabel(purpose, epochId)),
    };
  } finally {
    keys.privateKeyPkcs8.fill(0);
  }
}

/** The epoch's window as every key announcement carries it. */
export const announcedWindow = (
  row: Pick<TicketKeyRow, "epochId" | "issueFrom" | "issueUntil" | "redeemUntil">,
): AnnouncedWindow => ({
  epochId: row.epochId,
  issueFrom: row.issueFrom.toISOString(),
  issueUntil: row.issueUntil.toISOString(),
  redeemUntil: row.redeemUntil.toISOString(),
});

/** The SHA-256 (hex) a key's announcement carries. */
export const publicKeyHash = async (epoch: TicketKeyRow, purpose: KeyPurpose) =>
  toHex(await sha256(epoch.keys[purpose].publicKeySpki));

/** An epoch's key announcements, one per purpose: the ticket key's also fixes the epoch's protocol. */
export const keyAnnouncements = (epoch: TicketKeyRow): Promise<Announcement[]> =>
  Promise.all(
    KEY_PURPOSES.map(async (purpose): Promise<Announcement> => {
      const data = { ...announcedWindow(epoch), publicKeyHash: await publicKeyHash(epoch, purpose) };
      return purpose === "ticket"
        ? { kind: "ticket-key", petitionId: null, data: { ...data, protocol: epoch.protocol } }
        : { kind: keyName(purpose), petitionId: null, data };
    }),
  );

/** Scheduler job: the current and next epochs exist with all their keys; expired keys are destroyed. */
export async function ensureTicketEpochs(context: CoreContext): Promise<void> {
  const now = context.clock.now();
  const existing = await context.storage.listTicketKeys();
  for (const offset of [0, 1]) {
    const bounds = epochBounds(context.config.windows, now, offset);
    if (existing.some((key) => key.epochId === bounds.epochId)) continue;
    const keys = await Promise.all(KEY_PURPOSES.map((purpose) => sealedKeyPair(context, purpose, bounds.epochId)));
    const row: TicketKeyRow = {
      ...bounds,
      destroyed: false,
      keys: Object.fromEntries(KEY_PURPOSES.map((purpose, index) => [purpose, keys[index]!])) as TicketKeyRow["keys"],
      // Fixed for the epoch from now on, and announced with its key.
      protocol: {
        ...(await currentLimits(context)).values.nextProtocol,
        ticketKeyBits: await ticketKeyBits(keys[0]!.publicKeySpki),
      },
    };
    const announcements = await keyAnnouncements(row);
    await context.storage.transaction(async (transaction) => {
      // Shared, against publication: the entries queued below are in the queue before their slot is appended.
      await transaction.lockAnonymousIntakeShared();
      await transaction.insertTicketKey(row);
      for (const { kind, data } of announcements) await queueTransparencyEntry(context, transaction, kind, null, data);
    });
  }
  for (const key of existing) {
    if (!key.destroyed && key.redeemUntil.getTime() <= now.getTime()) {
      await context.storage.destroyTicketKey(key.epochId);
    }
  }
}

/** The key of the epoch now, or `undefined` when it has not been made or its key is destroyed. */
export async function currentEpoch(
  context: Pick<CoreContext, "config" | "clock" | "storage">,
): Promise<TicketKeyRow | undefined> {
  const bounds = epochBounds(context.config.windows, context.clock.now());
  const key = await context.storage.getTicketKey(bounds.epochId);
  return key && !key.destroyed ? key : undefined;
}

/** The current epoch, which a request made for an epoch must name: it is refused once the epoch has changed. */
export async function requestedEpoch(
  context: Pick<CoreContext, "config" | "clock" | "storage">,
  epochId: string,
): Promise<Result<TicketKeyRow, "no-epoch" | "epoch-changed">> {
  const epoch = await currentEpoch(context);
  if (!epoch) return err("no-epoch");
  return epoch.epochId === epochId ? ok(epoch) : err("epoch-changed");
}

type EpochReader = Pick<CoreContext, "clock" | "storage" | "settings" | "publicEpochs">;

/**
 * The public part of an epoch main holds, from this process's memory while it may be served (`PublicEpochCache`)
 * and from main otherwise. For checking a ticket, never for signing one: it holds no private key.
 */
export async function publicEpoch(context: EpochReader, epochId: string): Promise<PublicEpoch | undefined> {
  const now = context.clock.now();
  const kept = context.publicEpochs.at(epochId, now);
  if (kept) return kept;
  const row = await context.storage.getTicketKey(epochId);
  if (!row) return undefined;
  const epoch = publicPartOf(row);
  context.publicEpochs.keep(epoch, now, context.settings().slotMinutes);
  return epoch;
}

/** The public part of the epoch now, or `undefined` when it has not been made or its key is destroyed. */
export async function currentPublicEpoch(
  context: EpochReader & Pick<CoreContext, "config">,
): Promise<PublicEpoch | undefined> {
  const bounds = epochBounds(context.config.windows, context.clock.now());
  const epoch = await publicEpoch(context, bounds.epochId);
  return epoch && !epoch.destroyed ? epoch : undefined;
}

type EpochWindow = Pick<TicketKeyRow, "destroyed" | "issueFrom" | "redeemUntil">;

/** Redeemable: within the redemption window and the key not yet destroyed. */
export function isRedeemable<Epoch extends EpochWindow>(key: Epoch | undefined, now: Date): key is Epoch {
  return (
    key !== undefined &&
    !key.destroyed &&
    key.issueFrom.getTime() <= now.getTime() &&
    now.getTime() < key.redeemUntil.getTime()
  );
}

/**
 * Blind-signs `blinded` with the epoch's key for `purpose` (RFC 9474 §4.2). Undefined when that key is
 * missing or destroyed, or `blinded` is not valid for it.
 */
export async function signBlinded(
  context: CoreContext,
  epoch: TicketKeyRow,
  blinded: Uint8Array,
  purpose: KeyPurpose = "ticket",
): Promise<Uint8Array | undefined> {
  const sealed = epoch.keys[purpose].privateKeySealed;
  if (epoch.destroyed || !sealed) return undefined;
  try {
    return await context.secretBox.blindSign(sealed, keySealLabel(purpose, epoch.epochId), blinded);
  } catch {
    return undefined;
  }
}

/**
 * A ticket as it is redeemed: its epoch and salt, from which its token is derived, and the blind signature over the
 * token with its RFC 9474 prefix.
 */
export interface RedeemedTicket {
  epochId: string;
  salt: Uint8Array;
  randomizer: Uint8Array;
  signature: Uint8Array;
}

/**
 * Whether `token` was signed with the epoch's key for `purpose` (RFC 9474 §4.5) while the epoch still redeems.
 * Only that key counts: a ticket signed for another purpose never verifies here.
 */
export async function verifyRedeemedTicket(
  context: EpochReader,
  ticket: RedeemedTicket,
  token: Uint8Array,
  purpose: KeyPurpose,
): Promise<Result<void, "epoch-not-redeemable" | "ticket-invalid">> {
  const epoch = await publicEpoch(context, ticket.epochId);
  if (!isRedeemable(epoch, context.clock.now())) return err("epoch-not-redeemable");
  const verified = await verifyTicket(
    await importTicketPublicKey(epoch.publicKeys[purpose]),
    token,
    ticket.randomizer,
    ticket.signature,
  );
  return verified ? ok(undefined) : err("ticket-invalid");
}
