// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Blind tickets: RFC 9474 RSABSSA-SHA384-PSS-Randomized with 3072-bit keys, via @cloudflare/blindrsa-ts. The server
 * blind-signs without seeing `token` (docs/protocol.md#2-blind-signatures-and-keys) and at redemption verifies the
 * signature over `randomizer ‖ token`, which it recomputes itself.
 */
import { RSABSSA } from "@cloudflare/blindrsa-ts";
import {
  bytesToBigInt,
  concatBytes,
  copyIntoFreshBuffer,
  fromBase64Url,
  labelledHash,
} from "@petitions/sealed-forms/primitives";
import { LABELS } from "./labels.ts";
import { KEY_ALGORITHM, TICKET_KEY_BITS } from "./ticket-key-size.ts";

const RANDOMIZER_LENGTH = 32;

const suite = RSABSSA.SHA384.PSS.Randomized();

export interface TicketKeyPair {
  publicKeySpki: Uint8Array;
  privateKeyPkcs8: Uint8Array;
}

export async function generateTicketKeyPair(): Promise<TicketKeyPair> {
  const { publicKey, privateKey } = await suite.generateKey({
    publicExponent: Uint8Array.from([1, 0, 1]),
    modulusLength: TICKET_KEY_BITS[TICKET_KEY_BITS.length - 1]!,
  });
  return {
    publicKeySpki: new Uint8Array(await crypto.subtle.exportKey("spki", publicKey)),
    privateKeyPkcs8: new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)),
  };
}

/** A ticket key is RSA of an allowed size with e = 65537; any other logged key is refused. */
export async function importTicketPublicKey(spki: Uint8Array): Promise<CryptoKey> {
  // Extractable: blindrsa-ts reads the modulus through JWK export.
  const key = await crypto.subtle.importKey("spki", copyIntoFreshBuffer(spki), KEY_ALGORITHM, true, ["verify"]);
  const { modulusLength, publicExponent } = key.algorithm as RsaHashedKeyAlgorithm;
  if (!TICKET_KEY_BITS.includes(modulusLength) || `${publicExponent}` !== "1,0,1")
    throw new RangeError("not a ticket key");
  return key;
}

/**
 * `token = H(L(ticket-v2) ‖ epochId ‖ salt)`: names no petition, so a ticket can be
 * collected before the petition is known. The proof message binds it to one sealed record.
 */
export function deriveTicketTokenV2(input: { epochId: string; salt: Uint8Array }): Promise<Uint8Array> {
  return labelledHash(LABELS.ticketV2, input.epochId, input.salt);
}

/** `admissionToken = H(L(admission) ‖ epochId ‖ commitment ‖ salt)`. Blinded like a ticket. */
export function deriveAdmissionToken(input: {
  epochId: string;
  commitment: string;
  salt: Uint8Array;
}): Promise<Uint8Array> {
  return labelledHash(LABELS.admission, input.epochId, input.commitment, input.salt);
}

export interface BlindedTicket {
  blinded: Uint8Array;
  /** Client-only unblinding state. */
  inverse: Uint8Array;
  /** RFC 9474 prepared message prefix, sent at redemption. */
  randomizer: Uint8Array;
}

export async function blindTicket(publicKey: CryptoKey, token: Uint8Array): Promise<BlindedTicket> {
  const prepared = suite.prepare(token);
  const { blindedMsg, inv } = await suite.blind(publicKey, prepared);
  return {
    blinded: blindedMsg,
    inverse: inv,
    randomizer: prepared.slice(0, RANDOMIZER_LENGTH),
  };
}

/** RFC 9474 §4.2: the signer refuses a blinded value that is not as long as the key's modulus and below it. */
export async function blindedFitsKey(publicKeySpki: Uint8Array, blinded: Uint8Array): Promise<boolean> {
  const { n } = await crypto.subtle.exportKey("jwk", await importTicketPublicKey(publicKeySpki));
  const modulus = fromBase64Url(n!);
  return blinded.length === modulus.length && bytesToBigInt(blinded) < bytesToBigInt(modulus);
}

/** Unblinds and verifies (RFC 9474 §4.4 Finalize includes verification). Throws on a bad signature. */
export function finalizeTicket(
  publicKey: CryptoKey,
  token: Uint8Array,
  ticket: Pick<BlindedTicket, "inverse" | "randomizer">,
  blindSignature: Uint8Array,
): Promise<Uint8Array> {
  return suite.finalize(publicKey, concatBytes(ticket.randomizer, token), blindSignature, ticket.inverse);
}

export async function verifyTicket(
  publicKey: CryptoKey,
  token: Uint8Array,
  randomizer: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (randomizer.length !== RANDOMIZER_LENGTH) return false;
  try {
    return await suite.verify(publicKey, signature, concatBytes(randomizer, token));
  } catch {
    return false;
  }
}
