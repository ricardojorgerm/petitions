// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Withdrawal notices (docs/protocol.md#4-anonymous-endpoints-and-failure-handling): applied by the author, with no
 * oracle. The signer proves with the signing scope (so the nullifier is the same as their signature's) and the
 * withdraw message label over a fresh single-use challenge. The server looks up nothing, stores no nullifiers, and
 * stores a sealed statement `{ challenge, proof }` for the author's browser to check and apply: a notice is only as
 * good as the signer's proof, never the site's word. The response is the same whether or not the identity ever signed.
 *
 * A guest has no identity to prove with: the notice carries the withdrawal secret `w`, which the author's browser
 * hashes to the tag sealed in the guest's record, and redeems a ticket of the guest withdrawal key, so each notice
 * costs one email. The secret is sealed to the author as `{ secret }`, never kept by the site.
 */
import {
  GUEST_SECRET_BYTES,
  canonicalBytes,
  deriveTicketTokenV2,
  signingScope,
  toBase64Url,
  withdrawalMessage,
  sha256,
  toHex,
} from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import { isAllowed } from "../../lifecycle.ts";
import { withdrawalsOpen } from "../../visibility.ts";
import { withdrawalOperationId } from "../../operation-ids.ts";
import type { CoreContext } from "../../context.ts";
import { acceptedBefore } from "./accepted.ts";
import { boundProof, sealStatement } from "../../statement.ts";
import type { StorageOperations } from "../../ports.ts";
import { err, ok, type Result } from "../../result.ts";
import { slotEnd } from "../../dates.ts";
import { verifyScopedProof, type ScopedProofError } from "../membership/scoped-proof.ts";
import { intakeSlot } from "../site/logs.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { verifyRedeemedTicket, type RedeemedTicket } from "../membership/epoch-keys.ts";

/** Whether this notice's operation was accepted before (`acceptedBefore`), by the intake or main's receipt. */
const noticeAccepted = (context: CoreContext, operationId: string) =>
  acceptedBefore(
    () => context.intake.find(operationId, context.storage),
    () => context.storage.intakeOperationExists(operationId),
  );

/** A notice's intake operation: the hash of exactly what it sent, so an exact retry is known again. */
const noticeOperationId = async (body: Record<string, unknown>) =>
  withdrawalOperationId(await sha256(canonicalBytes(body)));

/** A petition that takes withdrawals now. */
async function withdrawablePetition(context: CoreContext, petitionId: string) {
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found" as const);
  if (!isAllowed("withdraw", petition.state) || !withdrawalsOpen(petition)) return err("withdraw-not-allowed" as const);
  return ok(petition);
}

export function requestWithdrawalChallenge(context: CoreContext): Promise<Uint8Array> {
  return issueChallenge(context, challengePurpose.withdraw);
}

/** A member's withdrawal notice: the challenge and the proof over it. The service only reads it. */
export interface MemberWithdrawalRequest {
  readonly petitionId: string;
  readonly challenge: Uint8Array;
  readonly proof: Readonly<SemaphoreProof>;
}

export type WithdrawalError = "petition-not-found" | "withdraw-not-allowed" | "challenge-invalid" | ScopedProofError;

/**
 * Stores a member's withdrawal notice. It answers the same whether or not the identity ever signed; a refusal says only
 * why the notice itself is invalid.
 */
export async function submitWithdrawal(
  context: CoreContext,
  request: MemberWithdrawalRequest,
): Promise<Result<void, WithdrawalError>> {
  const operationId = await noticeOperationId({
    petitionId: request.petitionId,
    challenge: toBase64Url(request.challenge),
    proof: request.proof,
  });
  if (await noticeAccepted(context, operationId)) return ok(undefined);
  const withdrawable = await withdrawablePetition(context, request.petitionId);
  if (!withdrawable.ok) return withdrawable;
  const petition = withdrawable.value;

  // The challenge is reserved for this operation before its proof is checked and before its transaction, so an
  // exact retry finds it its own. A refused proof gives it back.
  const reservation = {
    hash: await sha256(request.challenge),
    binding: await context.secretBox.mac("withdrawal-challenge-reservation", canonicalBytes(operationId)),
  };
  if (!(await context.storage.reserveWithdrawalChallenge(reservation.hash, reservation.binding, context.clock.now()))) {
    if (await noticeAccepted(context, operationId)) return ok(undefined);
    return err("challenge-invalid");
  }
  const proved = await verifyScopedProof(context, petition.eligibleGroup, request.proof, {
    scope: await signingScope(request.petitionId),
    message: await withdrawalMessage(request.petitionId, petition.currentVersionHash, request.challenge),
  });
  if (!proved.ok) {
    await context.storage.releaseWithdrawalChallenge(reservation.hash, reservation.binding);
    return proved;
  }

  const filed = await context.storage.transaction(async (transaction) => {
    const held = await holdForNotice(context, transaction, operationId, request.petitionId);
    if (held === "staged") return ok(undefined);
    if (held === "closed") return err("withdraw-not-allowed" as const);
    const checkedAt = context.clock.now();
    if (!(await transaction.lockWithdrawalChallenge(reservation.hash, reservation.binding, checkedAt))) {
      // A concurrent exact retry may have consumed the challenge while this transaction waited.
      if (
        (await context.intake.find(operationId, transaction)) ||
        (await transaction.intakeOperationExists(operationId))
      )
        return ok(undefined);
      return err("challenge-invalid" as const);
    }
    const filed = await fileNotice(context, transaction, {
      petitionId: request.petitionId,
      operationId,
      earliestPublication: slotEnd(proved.value.root),
      place: [request.petitionId, proved.value.tag],
      seal: () =>
        sealStatement(petition.petitionPublicKey, petition.currentVersionHash, {
          kind: "withdrawal",
          signer: "member",
          data: { challenge: toBase64Url(request.challenge), proof: boundProof(request.proof) },
        }),
    });
    if (filed === "place-used") {
      // The challenge row is locked and this request has no accepted operation: the challenge stays usable
      // until expiry, so a lost response can be retried.
      await transaction.releaseWithdrawalChallenge(reservation.hash, reservation.binding);
      return ok(undefined);
    }
    return ok(undefined);
  });
  // Spent once the notice is durable, so a retry after a busy answer finds the challenge still reserved for it.
  const { hash, binding } = reservation;
  if (filed.ok) await context.storage.consumeChallenge(hash, challengePurpose.withdraw, context.clock.now(), binding);
  return filed;
}

/** A checked notice, ready to file whichever kind of proof or ticket stands behind it. */
interface CheckedNotice {
  petitionId: string;
  operationId: string;
  /** As `CheckedSubmission.earliestPublication` (submission.ts). */
  earliestPublication?: Date;
  /**
   * What uses up the day's one place, hashed with the day under the server secret: the same parts on the
   * same day always give the same tag, and the tag alone names nothing.
   */
  place: readonly unknown[];
  seal: () => Promise<Uint8Array>;
}

/**
 * Inside the caller's transaction, with the petition held FOR SHARE: hands the notice to the intake for the
 * current slot of the public clock, unless its place for the day was used.
 */
async function fileNotice(
  context: CoreContext,
  transaction: StorageOperations,
  notice: CheckedNotice,
): Promise<"filed" | "place-used"> {
  const slot = await intakeSlot(context, transaction, notice.earliestPublication);
  const rateTag = await context.secretBox.mac("withdrawal-place", canonicalBytes([slot.day, ...notice.place]));
  if (await transaction.budgetSpent("withdrawal-place", rateTag, slot.day)) return "place-used";
  const row = {
    id: context.random.uuid(),
    petitionId: notice.petitionId,
    sealedStatement: await notice.seal(),
    exportNo: null,
    receivedDay: slot.day,
    slotNo: slot.slotNo,
    slotMinutes: slot.slotMinutes,
  };
  const accepted = await context.intake.accept(
    { kind: "withdrawal", id: notice.operationId, row, rateTag, ...slot },
    transaction,
  );
  return accepted === "spent" ? "place-used" : "filed";
}

/**
 * The start of every notice's transaction. An operation already accepted, in the intake or in main, is an
 * exact retry ("staged"). Otherwise the petition is held FOR SHARE, so a moderation action cannot race the
 * notice, and must still accept withdrawals.
 */
async function holdForNotice(
  context: CoreContext,
  transaction: StorageOperations,
  operationId: string,
  petitionId: string,
): Promise<"staged" | "closed" | "open"> {
  await transaction.lockAnonymousIntakeShared();
  if ((await context.intake.find(operationId, transaction)) || (await transaction.intakeOperationExists(operationId)))
    return "staged";
  const locked = await transaction.lockPetition(petitionId, "share");
  return locked && isAllowed("withdraw", locked.state) && withdrawalsOpen(locked) ? "open" : "closed";
}

export interface GuestWithdrawalRequest {
  petitionId: string;
  /** The withdrawal ticket: its token is `H(L(ticket-v2) ‖ epochId ‖ salt)`. */
  ticket: RedeemedTicket;
  /** The withdrawal secret `w` the signer sealed the tag of in their record. */
  secret: Uint8Array;
}

export type GuestWithdrawalError =
  | "petition-not-found"
  | "withdraw-not-allowed"
  | "guest-not-allowed"
  | "secret-invalid"
  | "epoch-not-redeemable"
  | "ticket-invalid";

/**
 * A guest notice. Each withdrawal ticket buys one notice a day across the whole site (its place names the
 * ticket, not the petition); over that, the answer is the ordinary acknowledgement.
 */
export async function submitGuestWithdrawal(
  context: CoreContext,
  request: GuestWithdrawalRequest,
): Promise<Result<void, GuestWithdrawalError>> {
  const secret = toBase64Url(request.secret);
  const operationId = await noticeOperationId({
    petitionId: request.petitionId,
    epochId: request.ticket.epochId,
    salt: toBase64Url(request.ticket.salt),
    secret,
  });
  if (await noticeAccepted(context, operationId)) return ok(undefined);
  const withdrawable = await withdrawablePetition(context, request.petitionId);
  if (!withdrawable.ok) return withdrawable;
  const petition = withdrawable.value;
  if (!petition.guestSignatures) return err("guest-not-allowed");
  if (request.secret.length !== GUEST_SECRET_BYTES) return err("secret-invalid");
  const token = await deriveTicketTokenV2(request.ticket);
  const ticket = await verifyRedeemedTicket(context, request.ticket, token, "guest-withdrawal");
  if (!ticket.ok) return ticket;
  const ticketHash = toHex(await sha256(token));

  return context.storage.transaction(async (transaction) => {
    const held = await holdForNotice(context, transaction, operationId, request.petitionId);
    if (held === "staged") return ok(undefined);
    if (held === "closed") return err("withdraw-not-allowed" as const);
    // A used place is answered like any other notice: the same acknowledgement, nothing filed.
    await fileNotice(context, transaction, {
      petitionId: request.petitionId,
      operationId,
      place: ["g", ticketHash],
      seal: () =>
        sealStatement(petition.petitionPublicKey, petition.currentVersionHash, {
          kind: "withdrawal",
          signer: "guest",
          data: { proof: { kind: "secret", secret } },
        }),
    });
    return ok(undefined);
  });
}
