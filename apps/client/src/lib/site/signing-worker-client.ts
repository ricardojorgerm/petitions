// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Main-thread client for the signing worker, which the membership and signing code use. */
import type { AssertionEvidence, RecordedAssertionExpectations } from "@petitions/crypto";
import type { PreparedTicket } from "../../protocol/ticket.ts";
import type { SigningOperations } from "../../workers/signing-core.ts";
import { operationWorker } from "../../workers/messaging.ts";
import { loadedPageData } from "./page.ts";

const client = operationWorker<SigningOperations>(() => loadedPageData()?.signer, "signing helper");

export const prepareTicketInWorker = (input: SigningOperations["prepare"]["request"]["input"]) =>
  client.call({ type: "prepare", input });
export const prepareAdmissionTokenInWorker = (input: SigningOperations["prepare-admission"]["request"]["input"]) =>
  client.call({ type: "prepare-admission", input });
export const finalizeBlindedTokenInWorker = (
  ticket: PreparedTicket,
  epochPublicKeySpki: Uint8Array,
  blindSignature: Uint8Array,
) => client.call({ type: "finish", ticket, epochPublicKeySpki, blindSignature });
export const verifyEvidenceInWorker = (evidence: AssertionEvidence, expectations: RecordedAssertionExpectations) =>
  client.call({ type: "verify", evidence, expectations });
