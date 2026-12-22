// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The cookie-less submission body (JSON, base64url fields), a member's (`/api/submissions`) or a guest's
 * (`/api/submissions/guest`). No prover code: safe for main-thread bundles.
 */
import { isObject, toBase64Url } from "@petitions/crypto";
import { isSemaphoreProof, type SemaphoreProof } from "@petitions/crypto/semaphore-identity";
import { redeemedTicket, type PreparedTicket, type RedeemedTicketBody } from "./ticket.ts";
import { isString } from "./decode.ts";

/** A submission as it is sent and kept for an exact retry: the server's `SignatureSubmissionRequest` with its bytes as base64url. */
export interface SubmissionBody {
  petitionId: string;
  versionHash: string;
  ciphertext: string;
  ticket: RedeemedTicketBody;
  proof: SemaphoreProof;
}

export function submissionBody(input: {
  petitionId: string;
  versionHash: Uint8Array;
  ciphertext: Uint8Array;
  ticket: PreparedTicket;
  ticketSignature: Uint8Array;
  proof: SemaphoreProof;
}): SubmissionBody {
  return {
    petitionId: input.petitionId,
    versionHash: toBase64Url(input.versionHash),
    ciphertext: toBase64Url(input.ciphertext),
    ticket: redeemedTicket(input.ticket, input.ticketSignature),
    proof: input.proof,
  };
}

const TEXT_FIELDS = ["petitionId", "versionHash", "ciphertext"] as const;
const TICKET_FIELDS = ["epochId", "salt", "randomizer", "signature"] as const;
const isTicketBody = (value: unknown) => isObject(value) && TICKET_FIELDS.every((field) => isString(value[field]));

/**
 * Whether a body read back from device storage is a submission body, before it is re-sent: what is kept is
 * the device's own, but storage is read as unknown. The site checks the contents, as it did the first time.
 */
export function isSubmissionBody(value: unknown): value is SubmissionBody {
  return (
    isObject(value) &&
    TEXT_FIELDS.every((field) => isString(value[field])) &&
    isTicketBody(value["ticket"]) &&
    isSemaphoreProof(value["proof"])
  );
}
