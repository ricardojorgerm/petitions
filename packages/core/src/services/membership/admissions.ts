// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Admission: a group place only after a mailbox check. The email step blind-signs an admission token; the browser
 * unblinds it and sends it here with its commitment, carrying no session, account or petition. The commitment joins
 * the group through the intake, and the answer is the private suffix through the newcomer's own commitment.
 */
import { deriveAdmissionToken, importTicketPublicKey, sha256, verifyTicket } from "@petitions/crypto";
import { isIdentityCommitment } from "@petitions/crypto/semaphore-identity";
import type { CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import { MEMBERS_GROUP } from "../../constants.ts";
import { admissionOperationId } from "../../operation-ids.ts";
import { openGroups, privateGroupView, type GroupView } from "./groups.ts";
import { queuePrivateGroupChange } from "./pending-group.ts";
import { intakeSlot } from "../site/logs.ts";
import { isRedeemable, type RedeemedTicket } from "./epoch-keys.ts";

export type AdmissionError = "admission-invalid" | "epoch-not-redeemable";

export interface AdmissionRequest {
  commitment: string;
  /** The admission ticket: its token is `H(L(admission) ‖ epochId ‖ commitment ‖ salt)`. */
  ticket: RedeemedTicket;
}

/** The commitments added since the logged view, through the newcomer's own, and the root they give. */
export type PrivateGroupView = GroupView | undefined;

/**
 * Idempotent: the same admission again, or a commitment already in the group, answers the same success
 * (with the private view while the newcomer's slot is open). A token already spent on another commitment is
 * refused.
 */
export async function admit(
  context: CoreContext,
  request: AdmissionRequest,
): Promise<Result<PrivateGroupView, AdmissionError>> {
  const { ticket } = request;
  if (!isIdentityCommitment(request.commitment) || ticket.salt.length !== 32) return err("admission-invalid");
  const key = await context.storage.getTicketKey(ticket.epochId);
  if (!isRedeemable(key, context.clock.now())) return err("epoch-not-redeemable");
  const token = await deriveAdmissionToken({ ...ticket, commitment: request.commitment });
  const publicKey = await importTicketPublicKey(key.keys.admission.publicKeySpki);
  if (!(await verifyTicket(publicKey, token, ticket.randomizer, ticket.signature))) return err("admission-invalid");
  const tokenHash = await sha256(token);
  return context.storage.transaction(async (transaction) => {
    // Shared against publication and closing, exclusive among membership changes: signing is not held up.
    await transaction.lockAnonymousIntakeShared();
    await transaction.lockMembershipIntake(MEMBERS_GROUP);
    // Read through this transaction: through the pool it would need a second connection while holding this
    // one, and as many admissions at once as the pool has connections would each wait for one that none of
    // them can give back.
    const open = await openGroups({ storage: transaction }, MEMBERS_GROUP);
    let groupId: string | undefined;
    for (const candidate of open) {
      if (await transaction.hasCommitment(candidate, request.commitment))
        return ok(
          await privateGroupView({ storage: transaction, clock: context.clock }, request.commitment, candidate),
        );
      const pending = await context.intake.pendingGroup(candidate, transaction);
      if (pending.some((change) => change.commitment === request.commitment)) {
        groupId = candidate;
        break;
      }
    }
    if (groupId === undefined) {
      if (await transaction.isAdmissionSpent(tokenHash)) return err("admission-invalid" as const);
      // Prefer the newest generation whose logged membership already meets the floor. During renewal,
      // the older generation remains usable until closure; this avoids a new clock wait on confirmation.
      groupId = open[0] ?? MEMBERS_GROUP;
      for (const candidate of open)
        if (((await transaction.lastLoggedGroupRoot(candidate))?.size ?? 0) >= context.settings().anonymityFloor) {
          groupId = candidate;
          break;
        }
    }
    // The admission's token is spent, and its leaf added, when the reservation reaches main.
    const result = await queuePrivateGroupChange(transaction, context.intake, {
      kind: "admission",
      id: admissionOperationId(tokenHash),
      tokenHash,
      epochId: ticket.epochId,
      groupId,
      commitment: request.commitment,
      ...(await intakeSlot(context, transaction)),
    });
    return result.outcome === "spent" ? err("admission-invalid" as const) : ok(result.view);
  });
}
