// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Admission from the browser: the blinded token the email request carries, and the admission sent when the link is
 * opened.
 */
import { fromBase64Url } from "@petitions/crypto";
import { ApiError, post } from "../site/api.ts";
import { keepPrivateView, type EpochKey, type PrivateGroupView } from "./groups.ts";
import { finalizeBlindedTokenInWorker, prepareAdmissionTokenInWorker } from "../site/signing-worker-client.ts";
import { redeemedTicket, restoreBlinding, storeBlinding, type StoredBlinding } from "../../protocol/ticket.ts";

/** A prepared admission as kept sealed with a pending signature or withdrawal. */
export interface StoredAdmission extends StoredBlinding {
  commitment: string;
}

/** Blinds an admission token for `commitment` under the epoch's admission key, which it has if the log announces it. */
export async function prepareAdmission(epoch: EpochKey, commitment: string): Promise<StoredAdmission> {
  const admissionKeySpki = epoch.keys.admission;
  if (!admissionKeySpki) throw new ApiError("ticket-key-unlogged", "", 400);
  const prepared = await prepareAdmissionTokenInWorker({ epochId: epoch.epochId, admissionKeySpki, commitment });
  return { commitment, ...storeBlinding(prepared) };
}

/**
 * Opening the link is the mailbox check: the admission is sent now, with no cookie and nothing about the
 * account or petition. Idempotent. The identity joins at once; its root becomes
 * public when the slot closes, and the answer gives this device what it needs to prove before then.
 */
export async function admitIdentity(
  admission: StoredAdmission,
  epoch: EpochKey,
  blindSignature: string,
): Promise<void> {
  const key = epoch.keys.admission;
  if (!key) throw new ApiError("ticket-key-unlogged", "", 400);
  const prepared = restoreBlinding(epoch.epochId, admission);
  const signature = await finalizeBlindedTokenInWorker(prepared, key, fromBase64Url(blindSignature));
  const answer = await post<{ group: PrivateGroupView | null }>(
    "/api/admissions",
    {
      commitment: admission.commitment,
      ticket: redeemedTicket(prepared, signature),
    },
    true,
  );
  if (answer.group) await keepPrivateView(answer.group);
}
