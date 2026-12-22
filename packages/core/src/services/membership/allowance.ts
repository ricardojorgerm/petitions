// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The weekly ticket allowance: once per epoch and device slot, an anonymous request with a membership proof whose scope
 * is the slot's and whose message binds a fixed number of blinded tickets. Only the tag's hash is kept, with the
 * batch's hash, so an exact retry is signed again and any other batch is refused. Nothing names an account or a
 * petition.
 */
import { allowanceBatchHash, allowanceMessage, allowanceScope, blindedFitsKey, bytesEqual } from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import type { CoreContext } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import { MEMBERS_GROUP } from "../../constants.ts";
import { requestedEpoch, signBlinded } from "./epoch-keys.ts";
import { isSlot, statedTagHash, verifyScopedProof, type ScopedProofError } from "./scoped-proof.ts";

export interface AllowanceRequest {
  epochId: string;
  slot: number;
  proof: SemaphoreProof;
  blinded: Uint8Array[];
}

export type AllowanceError =
  "allowance-invalid" | "no-epoch" | "epoch-changed" | "allowance-spent" | "blinded-invalid" | ScopedProofError;

export async function issueAllowance(
  context: CoreContext,
  request: AllowanceRequest,
): Promise<Result<{ blindSignatures: Uint8Array[] }, AllowanceError>> {
  // Collected for the current epoch only, in the sizes it fixed.
  const requested = await requestedEpoch(context, request.epochId);
  if (!requested.ok) return requested;
  const epoch = requested.value;
  const { ticketSlotsPerAccount, ticketsPerDevicePerWeek } = epoch.protocol;
  if (!isSlot(request.slot, ticketSlotsPerAccount) || request.blinded.length !== ticketsPerDevicePerWeek)
    return err("allowance-invalid");
  // Before the costly proof check: each value as long as the epoch key's modulus and below it.
  const fits = await Promise.all(
    request.blinded.map((blinded) => blindedFitsKey(epoch.keys.ticket.publicKeySpki, blinded)),
  );
  if (fits.includes(false)) return err("allowance-invalid");
  const batchHash = await allowanceBatchHash(request.blinded);
  // A slot that spent another batch this epoch is refused before the proof is checked or anything signed. Two
  // different batches at the same moment both get here; the insert below keeps one, and the other's signatures go.
  const slotTag = await statedTagHash(request.proof);
  if (!slotTag) return err("proof-invalid");
  const spentBatch = await context.storage.spentAllowanceBatch(request.epochId, slotTag);
  if (spentBatch && !bytesEqual(spentBatch, batchHash)) return err("allowance-spent");
  const proved = await verifyScopedProof(context, MEMBERS_GROUP, request.proof, {
    scope: await allowanceScope(request.epochId, request.slot),
    message: await allowanceMessage(request.epochId, request.slot, batchHash),
  });
  if (!proved.ok) return proved;
  // RSA blind signing is deterministic, so an exact retry gets the very same signatures.
  const blindSignatures: Uint8Array[] = [];
  for (const blinded of request.blinded) {
    const signature = await signBlinded(context, epoch, blinded);
    if (!signature) return err("blinded-invalid");
    blindSignatures.push(signature);
  }
  const spent = await context.storage.spendAllowance(request.epochId, slotTag, batchHash);
  if (spent === "other") return err("allowance-spent");
  return ok({ blindSignatures });
}
