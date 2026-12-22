// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Blind tickets and the author-signature check, in a lazily loaded worker so the first load stays light. */
import { verifyRecordedAssertion, type AssertionEvidence, type RecordedAssertionExpectations } from "@petitions/crypto";
import { finalizeBlindedToken, prepareAdmissionToken, prepareTicket, type PreparedTicket } from "../protocol/ticket.ts";
import type { Handlers } from "./messaging.ts";

/** What the signing worker does: each operation's request fields and its answer. */
export interface SigningOperations {
  prepare: { request: { input: Parameters<typeof prepareTicket>[0] }; result: PreparedTicket };
  "prepare-admission": { request: { input: Parameters<typeof prepareAdmissionToken>[0] }; result: PreparedTicket };
  finish: {
    request: { ticket: PreparedTicket; epochPublicKeySpki: Uint8Array; blindSignature: Uint8Array };
    result: Uint8Array;
  };
  verify: { request: { evidence: AssertionEvidence; expectations: RecordedAssertionExpectations }; result: boolean };
}

export const signingHandlers: Handlers<SigningOperations> = {
  prepare: (request) => prepareTicket(request.input),
  "prepare-admission": (request) => prepareAdmissionToken(request.input),
  finish: (request) => finalizeBlindedToken(request.ticket, request.epochPublicKeySpki, request.blindSignature),
  verify: (request) => verifyRecordedAssertion(request.evidence, request.expectations),
};
