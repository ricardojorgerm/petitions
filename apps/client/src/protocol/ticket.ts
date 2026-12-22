// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Ticket preparation in the browser: derive the token, blind it for the epoch key, then unblind and check the
 * signature.
 */
import {
  blindTicket,
  deriveAdmissionToken,
  deriveTicketTokenV2,
  finalizeTicket,
  fromBase64Url,
  importTicketPublicKey,
  randomBytes,
  toBase64Url,
} from "@petitions/crypto";

export interface PreparedTicket {
  epochId: string;
  salt: Uint8Array;
  token: Uint8Array;
  blinded: Uint8Array;
  inverse: Uint8Array;
  randomizer: Uint8Array;
}

/**
 * A prepared ticket's blinding state as it is kept, sealed with a waiting signature or in the device's wallet:
 * its byte fields as base64url. Admission tokens and signing tickets mean different things but keep the same
 * state. The encoding must not change: a ticket kept before an upgrade still has to finish.
 */
export interface StoredBlinding {
  salt: string;
  token: string;
  inverse: string;
  randomizer: string;
  blinded: string;
}

/** A ticket as a request spends it (the site's `RedeemedTicket`), its bytes as base64url. */
export interface RedeemedTicketBody {
  epochId: string;
  salt: string;
  randomizer: string;
  signature: string;
}

/** A signing ticket kept with a signature waiting for its email confirmation. */
export type StoredTicket = StoredBlinding & { epochId: string };

export function storeTicket(ticket: PreparedTicket): StoredTicket {
  return { epochId: ticket.epochId, ...storeBlinding(ticket) };
}

export function storeBlinding(ticket: PreparedTicket): StoredBlinding {
  return {
    salt: toBase64Url(ticket.salt),
    token: toBase64Url(ticket.token),
    inverse: toBase64Url(ticket.inverse),
    randomizer: toBase64Url(ticket.randomizer),
    blinded: toBase64Url(ticket.blinded),
  };
}

/** A prepared ticket and its unblinded signature, as a request spends them. */
export function redeemedTicket(ticket: PreparedTicket, signature: Uint8Array): RedeemedTicketBody {
  return {
    epochId: ticket.epochId,
    salt: toBase64Url(ticket.salt),
    randomizer: toBase64Url(ticket.randomizer),
    signature: toBase64Url(signature),
  };
}

/** The prepared ticket again, for `epochId`. */
export function restoreBlinding(epochId: string, stored: StoredBlinding): PreparedTicket {
  return {
    epochId,
    salt: fromBase64Url(stored.salt),
    token: fromBase64Url(stored.token),
    blinded: fromBase64Url(stored.blinded),
    inverse: fromBase64Url(stored.inverse),
    randomizer: fromBase64Url(stored.randomizer),
  };
}

/** A v2 ticket: the token names no petition; the proof message binds it to the record. */
export async function prepareTicket(input: {
  epochId: string;
  epochPublicKeySpki: Uint8Array;
}): Promise<PreparedTicket> {
  const salt = randomBytes(32);
  const token = await deriveTicketTokenV2({ epochId: input.epochId, salt });
  const publicKey = await importTicketPublicKey(input.epochPublicKeySpki);
  const blinded = await blindTicket(publicKey, token);
  return { epochId: input.epochId, salt, token, ...blinded };
}

/**
 * An admission request: `H(L(admission) ‖ epochId ‖ commitment ‖ salt)`, blinded for the
 * epoch's admission key. Unblinded with `finalizeBlindedToken` and the admission key.
 */
export async function prepareAdmissionToken(input: {
  epochId: string;
  admissionKeySpki: Uint8Array;
  commitment: string;
}): Promise<PreparedTicket> {
  const salt = randomBytes(32);
  const token = await deriveAdmissionToken({ epochId: input.epochId, commitment: input.commitment, salt });
  const blinded = await blindTicket(await importTicketPublicKey(input.admissionKeySpki), token);
  return { epochId: input.epochId, salt, token, ...blinded };
}

/** Unblinds and verifies against the logged epoch key; throws if the server signed with anything else. */
export async function finalizeBlindedToken(
  ticket: PreparedTicket,
  epochPublicKeySpki: Uint8Array,
  blindSignature: Uint8Array,
): Promise<Uint8Array> {
  const publicKey = await importTicketPublicKey(epochPublicKeySpki);
  return finalizeTicket(publicKey, ticket.token, ticket, blindSignature);
}
