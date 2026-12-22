// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signing proof verification and uniform redemption. Checks run in this order, cheapest first, each only if the
 * previous passed:
 *   1. lifecycle allows Sign, versionHash is current, ciphertext size within bounds
 *   2. epoch redeemable; token recomputed; ticket signature verifies
 *   3. merkleTreeRoot is a published root of group(D), in window, at or above the anonymity floor
 *   4. recomputed scope and message match and the proof verifies
 * Then one transaction hands the submission to the intake, which spends the ticket (the only uniqueness rule);
 * nullifiers are never checked for uniqueness or stored in clear. A guest submission pays with a ticket of the guest
 * key and proves membership of a group of one, so check 3 is skipped; its nullifier is dropped. An exact retry of an
 * accepted body succeeds first.
 */
import {
  ciphertextHash,
  deriveTicketTokenV2,
  sha256,
  signingMessage,
  signingScope,
  submissionHash as hashSubmissionBody,
  isSealedRecord,
  toBase64Url,
  toHex,
  bytesEqual,
} from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import { signingOpen } from "../../visibility.ts";
import { signatureOperationId } from "../../operation-ids.ts";
import { today, type CoreContext } from "../../context.ts";
import { acceptedBefore } from "./accepted.ts";
import type { Day } from "../../dates.ts";
import type { PetitionRow, SubmissionRow } from "../../rows.ts";
import type { KeyPurpose } from "../../key-purposes.ts";
import { boundProof, sealStatement, type SignatureStatement } from "../../statement.ts";
import { err, ok, type Result } from "../../result.ts";
import { slotEnd } from "../../dates.ts";
import { intakeSlot } from "../site/logs.ts";
import { verifyProof, verifyScopedProof, type ScopedProofError } from "../membership/scoped-proof.ts";
import { verifyRedeemedTicket, type RedeemedTicket } from "../membership/epoch-keys.ts";

/**
 * A submission, a member's or a guest's: the record, the ticket that pays for it, and the proof. The services
 * only read it, so a caller can send the same object again as a retry.
 */
export interface SignatureSubmissionRequest {
  readonly petitionId: string;
  readonly versionHash: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly ticket: Readonly<RedeemedTicket>;
  readonly proof: Readonly<SemaphoreProof>;
}

export type SubmitError =
  | "petition-not-found"
  | "petition-closed"
  | "version-mismatch"
  | "ciphertext-size"
  | "epoch-not-redeemable"
  | "ticket-invalid"
  | "ticket-spent"
  | "guest-not-allowed"
  | ScopedProofError;

/** The canonical body hashed for identical-retry detection. */
function submitBody(request: SignatureSubmissionRequest): Record<string, unknown> {
  return {
    petitionId: request.petitionId,
    versionHash: toBase64Url(request.versionHash),
    ciphertext: toBase64Url(request.ciphertext),
    ticket: {
      epochId: request.ticket.epochId,
      salt: toBase64Url(request.ticket.salt),
      randomizer: toBase64Url(request.ticket.randomizer),
      signature: toBase64Url(request.ticket.signature),
    },
    proof: request.proof,
  };
}

/** How a submission is known again: its body's hash, its intake operation, and its ticket's spend. */
async function deriveSubmissionIdentifiers(request: SignatureSubmissionRequest) {
  const submissionHash = await hashSubmissionBody(submitBody(request));
  const token = await deriveTicketTokenV2(request.ticket);
  return { submissionHash, operationId: signatureOperationId(submissionHash), token, ticketHash: await sha256(token) };
}

/** Whether this exact body was accepted before (`acceptedBefore`): by its intake operation, then its body's hash. */
function hasAcceptedSubmission(
  context: CoreContext,
  petitionId: string,
  keys: Awaited<ReturnType<typeof deriveSubmissionIdentifiers>>,
): Promise<boolean> {
  const { intake, storage } = context;
  return acceptedBefore(
    () => intake.find(keys.operationId, storage, keys.ticketHash),
    () => storage.submissionAccepted(keys.operationId, petitionId, keys.submissionHash),
  );
}

/** Checks 1 and 2, for every kind: the petition takes signatures on this version, and the record's size is in bounds. */
function signablePetition(
  context: Pick<CoreContext, "config">,
  petition: PetitionRow | undefined,
  request: SignatureSubmissionRequest,
  day: Day,
) {
  if (!petition) return err("petition-not-found" as const);
  if (!signingOpen(petition, day)) return err("petition-closed" as const);
  if (!bytesEqual(petition.currentVersionHash, request.versionHash)) return err("version-mismatch" as const);
  if (!isSealedRecord(request.ciphertext, context.config.submission.maxCiphertextBytes))
    return err("ciphertext-size" as const);
  return ok(petition);
}

/** The epoch key whose tickets pay for each signer's submission. */
const SIGNING_TICKETS = { member: "ticket", guest: "guest" } as const satisfies Record<string, KeyPurpose>;

/**
 * A member's or a guest's submission, through checks 1–5 (see the module comment). A guest's ticket only the
 * guest signing email route issues; its statement says the row is a guest's, whose tag is sealed in the record.
 */
export async function submitSignature(
  context: CoreContext,
  signer: keyof typeof SIGNING_TICKETS,
  request: SignatureSubmissionRequest,
): Promise<Result<void, SubmitError>> {
  const day = today(context);
  const keys = await deriveSubmissionIdentifiers(request);
  // None of the three reads depends on another; the checks keep their order below.
  const [accepted, stored, spent] = await Promise.all([
    hasAcceptedSubmission(context, request.petitionId, keys),
    context.storage.getPetition(request.petitionId),
    context.storage.isTicketSpent(keys.ticketHash),
  ]);
  if (accepted) return ok(undefined);

  // 1–2. Lifecycle, version and size.
  const signable = signablePetition(context, stored, request, day);
  if (!signable.ok) return signable;
  const petition = signable.value;
  if (signer === "guest" && !petition.guestSignatures) return err("guest-not-allowed");

  // 3. Ticket: the token names no petition; the proof message below binds it to this record and version.
  const ticket = await verifyRedeemedTicket(context, request.ticket, keys.token, SIGNING_TICKETS[signer]);
  if (!ticket.ok) return ticket;
  // Known before the proof's cost; checked again in the transaction, for a race.
  if (spent) return err("ticket-spent");
  const recordHash = await ciphertextHash(request.ciphertext);
  const expected = {
    scope: await signingScope(request.petitionId),
    message: await signingMessage(request.versionHash, recordHash, keys.token),
  };

  // 4–5. Root and proof; a guest's proof is over its throwaway group, so any root.
  let statement: SignatureStatement;
  let earliestPublication: Date | undefined;
  if (signer === "member") {
    const proved = await verifyScopedProof(context, petition.eligibleGroup, request.proof, expected);
    if (!proved.ok) return proved;
    // The proof reaches the author sealed, who verifies it again.
    statement = {
      kind: "signature",
      signer,
      data: {
        ciphertextHash: toHex(recordHash),
        ticketToken: toBase64Url(keys.token),
        proof: boundProof(request.proof),
      },
    };
    earliestPublication = slotEnd(proved.value.root);
  } else {
    if ((await verifyProof(context, request.proof, expected)) === undefined) return err("proof-invalid");
    statement = { kind: "signature", signer, data: { ciphertextHash: toHex(recordHash), proof: { kind: "none" } } };
  }
  const sealedStatement = await sealStatement(petition.petitionPublicKey, request.versionHash, statement);
  // The caller's request stays as it was (its proof included): sent again, it is answered as a retry.

  return storeSubmission(context, {
    row: {
      petitionId: request.petitionId,
      versionHash: request.versionHash,
      ciphertext: request.ciphertext,
      sealedStatement,
      submissionHash: keys.submissionHash,
    },
    operationId: keys.operationId,
    ticketHash: keys.ticketHash,
    epochId: request.ticket.epochId,
    ciphertextHash: recordHash,
    ...(earliestPublication && { earliestPublication }),
  });
}

/** A checked submission, ready to store whichever kind of ticket paid for it. */
interface CheckedSubmission {
  row: Pick<SubmissionRow, "petitionId" | "versionHash" | "ciphertext" | "sealedStatement" | "submissionHash">;
  operationId: string;
  ticketHash: Uint8Array;
  epochId: string;
  ciphertextHash: Uint8Array;
  /**
   * The earliest publication boundary, the end of the proof root's slot: a submission is never published
   * before the membership it proves.
   */
  earliestPublication?: Date;
}

/**
 * One transaction, with the petition held FOR SHARE so a moderation action cannot race it, that hands the submission to
 * the intake. The spent ticket is the only uniqueness rule: an exact retry succeeds, any other reuse is refused.
 */
async function storeSubmission(
  context: CoreContext,
  submission: CheckedSubmission,
): Promise<Result<void, "petition-closed" | "ticket-spent">> {
  const { petitionId, submissionHash } = submission.row;
  const { operationId, ticketHash, epochId, ciphertextHash } = submission;
  return context.storage.transaction(async (transaction) => {
    await transaction.lockAnonymousIntakeShared();
    // Under the lock, three reads sent together on the transaction's connection.
    const [imported, slot, spent] = await Promise.all([
      transaction.intakeOperationExists(operationId),
      // The day of the slot it is filed in, which may be past the day its checks began.
      intakeSlot(context, transaction, submission.earliestPublication),
      transaction.isTicketSpent(ticketHash),
    ]);
    if (imported) return ok(undefined);
    const lockedPetition = await transaction.lockPetition(petitionId, "share");
    if (!lockedPetition || !signingOpen(lockedPetition, slot.day)) return err("petition-closed" as const);
    const { versionHash, ciphertext, sealedStatement } = submission.row;
    const row: SubmissionRow = {
      id: context.random.uuid(),
      petitionId,
      versionHash,
      ciphertext,
      sealedStatement,
      submissionHash,
      exportNo: null,
      receivedDay: slot.day,
    };
    if (spent) {
      if (await transaction.submissionHashExists(petitionId, submissionHash)) return ok(undefined);
      return err("ticket-spent" as const);
    }
    const outcome = await context.intake.accept(
      { kind: "submission", id: operationId, ...slot, row, ticketHash, epochId, ciphertextHash },
      transaction,
    );
    return outcome === "spent" ? err("ticket-spent" as const) : ok(undefined);
  });
}
