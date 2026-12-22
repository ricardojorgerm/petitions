// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The last part of every signing flow: wait until the identity is in a published batch, prove against the latest root
 * in the prover worker, submit cookie-less, and keep a receipt on this device. The exact body is handed to `keepBody`
 * before it is sent, so a lost answer can be re-sent; a failure after the request left is a `SubmissionFailure`.
 */
import { canonicalize, fromBase64Url, signingMessage, signingScope } from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore-identity";
import type { Translator } from "@petitions/core/i18n";
import { ApiError, CodedError, postUniform } from "../site/api.ts";
import { progress, sleep, status } from "../site/dom.ts";
import { commitmentFor, prove } from "../membership/prover.ts";
import { loadGroup, proveInGroup } from "../membership/groups.ts";
import { forgetTicket } from "../membership/allowance.ts";
import { submitDelay } from "./confirmation.ts";
import { rememberReceiptOnDevice, type Held, type Receipt, type ReceiptCapsule } from "./state.ts";
import { submissionBody, type SubmissionBody } from "../../protocol/submission-body.ts";
import type { PreparedTicket } from "../../protocol/ticket.ts";
import type { BasePageData } from "../site/page.ts";

export interface CompletionInput {
  receiptCapsule: ReceiptCapsule;
  walletTicketKey?: string;
  accountId: string;
  petitionId: string;
  slug: string;
  title: string;
  eligibleGroup: string;
  versionHash: Uint8Array;
  ciphertext: Uint8Array;
  ciphertextHash: Uint8Array;
  ticket: PreparedTicket;
  ticketSignature: Uint8Array;
  identitySecret: string;
  route: Receipt["route"];
  /** The configured random wait (`submitDelay`) before submitting, so it does not follow the link click at once. */
  randomDelay: boolean;
  /** Called with the exact body before it is sent; if it holds the body back or throws, nothing is sent. */
  keepBody?: (body: SubmissionBody) => Promise<Held | undefined>;
}

/** The request left, then `cause` went wrong. `retried`: after a "busy" the same body went again. */
export class SubmissionFailure extends Error {
  override readonly cause: unknown;
  readonly retried: boolean;
  constructor(cause: unknown, retried = false) {
    super("submission failed");
    this.cause = cause;
    this.retried = retried;
  }
}

/**
 * Retries the same request through the automatic recovery window. `path`: a guest's body goes to
 * `/api/submissions/guest`.
 */
export async function sendSubmission(body: SubmissionBody, path = "/api/submissions"): Promise<"received"> {
  const request: unknown = JSON.parse(canonicalize(body));
  let busy: ApiError | undefined;
  // Five attempts fit the minimum per-minute submission allowance.
  for (const delay of [500, 2_000, 8_000, 30_000, 0]) {
    try {
      // Only the site's receipt counts as accepted; any other success is caught below as a sent request.
      await postUniform(path, request, "received");
      return "received";
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "busy")) throw new SubmissionFailure(error, busy !== undefined);
      busy ??= error;
      await sleep(delay + (Math.random() * delay) / 2);
    }
  }
  // "Busy" every time: the request left, and its outcome is unknown.
  throw new SubmissionFailure(busy);
}

/**
 * The proof every signature carries, made in the prover worker: membership of `commitments`, bound to this
 * record and version, this ticket and this petition. A guest proves with a throwaway identity as the only
 * member, which costs the same work.
 */
export async function proveSignature(
  input: {
    identitySecret: Uint8Array;
    commitments: string[];
    petitionId: string;
    versionHash: Uint8Array;
    ciphertextHash: Uint8Array;
    token: Uint8Array;
  },
  data: Pick<BasePageData, "treeDepth" | "artifacts">,
  t: Translator | undefined,
): Promise<SemaphoreProof> {
  return prove(
    {
      identitySecret: input.identitySecret,
      commitments: input.commitments,
      message: await signingMessage(input.versionHash, input.ciphertextHash, input.token),
      scope: await signingScope(input.petitionId),
      treeDepth: data.treeDepth,
      artifacts: data.artifacts,
    },
    (percent) => t && progress(percent, t.t("sign.preparing", { percent: Math.round(percent) })),
  );
}

/** Without `t`, in the background: the page's own message and progress are left alone. */
export async function completeSignature(
  input: CompletionInput,
  data: BasePageData,
  t?: Translator,
): Promise<"received" | Held> {
  const identitySecret = fromBase64Url(input.identitySecret);
  const commitment = await commitmentFor(identitySecret);
  // Every caller has the identity in the group already, or (an email link) waits for it by trying again.
  const loaded = await loadGroup(input.eligibleGroup, commitment);
  if (loaded.status === "not-member") throw new CodedError("admission-pending");
  if (t) status("", "info");

  const proof = await proveInGroup(
    input.eligibleGroup,
    commitment,
    (group) =>
      proveSignature({ ...input, identitySecret, commitments: group.commitments, token: input.ticket.token }, data, t),
    loaded,
  ).finally(() => identitySecret.fill(0));
  if (input.randomDelay) await sleep(submitDelay(data));

  const body = submissionBody({
    petitionId: input.petitionId,
    versionHash: input.versionHash,
    ciphertext: input.ciphertext,
    ticket: input.ticket,
    ticketSignature: input.ticketSignature,
    proof,
  });
  const held = await input.keepBody?.(body);
  if (held) return held;
  const sent = await sendSubmission(body);
  // Received: its ticket is spent, and this device remembers it.
  if (input.walletTicketKey) await forgetTicket(input.walletTicketKey).catch(() => undefined);
  await rememberReceiptOnDevice(input.receiptCapsule).catch(() => undefined);
  return sent;
}
