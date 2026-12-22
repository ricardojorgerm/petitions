// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Settling signing attempts and withdrawal notices (docs/protocol.md#4-anonymous-endpoints-and-failure-handling).
 * Three outcomes: accepted, definitely rejected, unknown. Only a definite rejection removes an attempt. An unknown one
 * is finished by re-sending its exact body: the site accepts a byte-identical resubmission as the same signature, so
 * this either confirms the first try or completes it, and never makes a second signature. A failed retry cannot rule
 * out an earlier request still committing. The public log confirms acceptance, but absence never proves rejection.
 */
import { ApiError, postUniform } from "../site/api.ts";
import { hasSubmissionInLog } from "../site/logs.ts";
import { sendSubmission, SubmissionFailure } from "./complete.ts";
import { readRetry, settleAttempt, type Held, type Receipt, type Settlement } from "./state.ts";
import type { UnlockedAccount } from "../account/index.ts";
import type { SubmissionBody } from "../../protocol/submission-body.ts";

/** Answered before the route, so nothing was processed: a later try may pass. A 404 is an older replica. */
const GUARD = ["rate-limited", "work-needed", "not-found"];

/**
 * A submission's refusals given after the site's exact-retry lookup (`hasAcceptedSubmission`): an accepted body would
 * have been answered "received" there, so they settle a body sent before too. `ticket-spent` too, because the storing
 * transaction looks for this exact body before refusing a spent ticket.
 */
const AFTER_LOOKUP = [
  "petition-not-found",
  "petition-closed",
  "version-mismatch",
  "ciphertext-size",
  "epoch-not-redeemable",
  "ticket-invalid",
  "ticket-spent",
  "proof-invalid",
  "root-unknown",
  "root-expired",
  "root-below-floor",
  "guest-not-allowed",
];

/**
 * The table of refusals: which answers say for certain that a request did not commit, per kind of request. Anything not
 * listed, and any answer without a status (a network failure), is unknown. `final` refusals cannot change by sending
 * the same request again; `transient` ones may pass on a later try.
 */
export interface Refusals {
  final: string[];
  transient: string[];
}

/** A submission body sent for the first time: every refusal is about this request, which committed nothing. */
const SUBMISSION: Refusals = { final: ["request-invalid", ...AFTER_LOOKUP], transient: GUARD };
/** A body sent before, whose first answer was lost: a 429, a 404, "busy" and server errors say nothing of it. */
const SUBMISSION_RETRY: Refusals = { final: AFTER_LOOKUP, transient: [] };
/**
 * An email request (a signing or withdrawal ticket, a member's or a guest's). Every issuer answers these before it
 * queues the email, or from a transaction that rolls back ("busy" included: a full day or domain), so none of
 * them sent a link.
 */
export const EMAIL: Refusals = {
  final: ["request-invalid", "blinded-invalid", "email-invalid", "guest-disabled"],
  transient: [...GUARD, "no-epoch", "epoch-changed", "email-rate-limited", "busy"],
};
/**
 * A withdrawal notice, a member's or a guest's, sent again or for the first time: the site looks for an exact retry of a
 * filed notice before any of these.
 */
export const WITHDRAWAL: Refusals = {
  final: [...AFTER_LOOKUP, "request-invalid", "withdraw-not-allowed", "challenge-invalid", "secret-invalid"],
  transient: GUARD,
};

/**
 * What an answer says about the request it refused: "final" or "transient" when the request certainly did
 * not commit, undefined when that is not known.
 */
export function refusal(kind: Refusals, error: unknown): "final" | "transient" | undefined {
  if (!(error instanceof ApiError) || error.status === 0) return undefined;
  if (kind.final.includes(error.code)) return "final";
  return kind.transient.includes(error.code) ? "transient" : undefined;
}

/** What a failed submission says of its signature. */
export type Verdict = "not-sent" | "final" | "transient" | "unknown";

/** A retry's earlier request (`retry`) may still have committed, so only a listed refusal settles it. */
export function submissionVerdict(error: unknown, retry: boolean): Verdict {
  if (error instanceof SubmissionFailure)
    return refusal(retry || error.retried ? SUBMISSION_RETRY : SUBMISSION, error.cause) ?? "unknown";
  return retry ? "unknown" : "not-sent";
}

/**
 * Sends an email request whose pending record is already kept on this device. A definite refusal deletes the
 * record (`forgetPending`), since no link will come for it, and is thrown; after any other failure the record
 * stays for the email that may still arrive, and the answer is "maybe".
 */
export async function requestEmail(
  path: string,
  body: object,
  forgetPending: () => Promise<void>,
): Promise<"queued" | "maybe"> {
  try {
    await postUniform(path, { ...body, locale: document.documentElement.lang }, "queued");
    return "queued";
  } catch (error) {
    // No definite answer came: the email may still arrive.
    if (!refusal(EMAIL, error)) return "maybe";
    await forgetPending().catch(() => undefined);
    throw error;
  }
}

/** What one send settled. "refused": certainly not committed, and the verdict says why. "held": nothing was sent. */
export type Settled =
  | { state: "received" }
  | { state: "held"; reason: Held }
  | { state: "refused"; error: unknown; verdict: Exclude<Verdict, "unknown"> }
  | { state: "unknown" };

/** A signature as the public log names it (`ciphertextHash` in hex). */
type Logged = Pick<Receipt, "petitionId" | "ciphertextHash">;
/** The log confirms an acceptance but never proves a rejection (publication can lag). */
async function settleByLog(attempt: Logged | undefined): Promise<Settled> {
  const found = attempt && (await hasSubmissionInLog(attempt.petitionId, attempt.ciphertextHash).catch(() => false));
  return found ? { state: "received" } : { state: "unknown" };
}

/** Sends a signature once and settles it: by its verdict when definite, else by the log when `attempt` is given. */
export async function sendAndSettle(
  send: () => Promise<"received" | Held>,
  retry: boolean,
  attempt?: Logged,
): Promise<Settled> {
  try {
    const sent = await send();
    return sent === "received" ? { state: "received" } : { state: "held", reason: sent };
  } catch (failure) {
    const verdict = submissionVerdict(failure, retry);
    if (verdict === "unknown") return settleByLog(attempt);
    return { state: "refused", error: failure instanceof SubmissionFailure ? failure.cause : failure, verdict };
  }
}

/** Sends a kept body, exactly as kept, and settles it; with none kept, only the log can. */
export const settleKept = (
  body: SubmissionBody | undefined,
  retry: boolean,
  attempt: Logged,
  path?: string,
): Promise<Settled> => (body ? sendAndSettle(() => sendSubmission(body, path), retry, attempt) : settleByLog(attempt));

/** The record an attempt keeps for a settlement; one held back unsent stays as unknown as it was. */
const SETTLEMENTS = {
  received: "received",
  held: "unknown",
  refused: "removed",
  unknown: "unknown",
} as const satisfies Record<Settled["state"], Settlement>;
export const settlementOf = (settled: Settled): Settlement => SETTLEMENTS[settled.state];

/** Finishes an open attempt. Returns what is now known; the vault is updated to match. */
export async function finishAttempt(unlocked: UnlockedAccount, receipt: Receipt): Promise<Settlement> {
  const body = receipt.hasRetry ? await readRetry(unlocked, receipt) : undefined;
  const outcome = settlementOf(await settleKept(body, true, receipt));
  await settleAttempt(unlocked, receipt.ciphertextHash, outcome);
  return outcome;
}
