// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Withdrawing a guest signature (made by email, without an account). The withdrawal is always confirmed by email: the
 * request carries a blinded ticket for the epoch's guest withdrawal key, and the link brings its signature and the
 * mailbox key `k_m`. The secret then comes from a code the signer typed, or from this mailbox's receipt for the
 * petition, which only that key opens. A receipt still waiting for its outcome is never re-sent from here, since that
 * would submit the signature being withdrawn: its secret goes into the notice, and the body is dropped. The site
 * answers every notice alike, so the outcome is only that the notice was sent; only the receipt whose secret it
 * carried is then forgotten, and a mistyped code leaves the receipts as they were. The notice and that cleanup run
 * under the lock confirmation holds, so no other tab settles or re-sends the receipt in between.
 */
import { HOUR, MAX_PENDING_HOURS } from "@petitions/core/constants";
import { fromBase64Url, randomBytes, toBase64Url } from "@petitions/crypto";
import { ApiError, CodedError, postUniform } from "../site/api.ts";
import { refusal, requestEmail, WITHDRAWAL } from "./attempts.ts";
import { pendingSignatures, type GuestCredential } from "./confirmation.ts";
import { deviceTable, isNumber, isObject, isString, optional, shaped, shapedByKind } from "../site/device-tables.ts";
import { GUEST_RECEIPTS_LOCK, forgetGuestReceipt, openGuestReceipts } from "./guest-receipts.ts";
import { exclusive } from "../site/locks.ts";
import { epochKeyById, type EpochKey } from "../membership/groups.ts";
import { withWeekKey } from "../membership/week-key.ts";
import { prepareAdmission, type StoredAdmission } from "../membership/admission.ts";
import { finalizeBlindedTokenInWorker, prepareTicketInWorker } from "../site/signing-worker-client.ts";
import {
  redeemedTicket,
  restoreBlinding,
  storeTicket,
  type RedeemedTicketBody,
  type StoredTicket,
} from "../../protocol/ticket.ts";

/** A guest withdrawal waiting for its email link: what the device needs to send it, and nothing more. */
export interface GuestWithdrawalPending {
  kind: "guest";
  petitionId: string;
  slug: string;
  ticket: StoredTicket;
  /** A withdrawal code the signer typed (the secret, base64url). */
  code?: string;
  createdAt: number;
  /** Saved from the link, which a reload no longer carries; `body` before it is first sent. */
  completion?: { signature: string; mailboxKey: string; body?: GuestNoticeBody };
}

/** The body of `POST /api/withdrawals/guest`. */
interface GuestNoticeBody {
  petitionId: string;
  ticket: RedeemedTicketBody;
  /** The withdrawal secret, base64url. */
  secret: string;
}

/** An account's withdrawal waiting for its email link: what the device needs to send it, and nothing more. */
export interface PendingWithdrawal {
  kind: "member";
  petitionId: string;
  slug: string;
  eligibleGroup: string;
  identitySecret: string;
  /** When the identity had no entry in an open generation: it rejoins when the link is opened. */
  admission?: StoredAdmission;
  createdAt: number;
  completion?: { epochId?: string; admissionSignature?: string; body?: unknown };
}
/** The rejoining a kept link still has to finish before its notice goes (its body is not made yet), if any. */
export function owedAdmission({ admission, completion }: PendingWithdrawal) {
  const { epochId, admissionSignature, body } = completion ?? {};
  return admission && epochId && admissionSignature && body === undefined
    ? { admission, epochId, signature: admissionSignature }
    : undefined;
}
export type WaitingWithdrawal = PendingWithdrawal | GuestWithdrawalPending;
const guestWithdrawal = (waiting: WaitingWithdrawal | undefined) => (waiting?.kind === "guest" ? waiting : undefined);

function decodeWithdrawal(stored: unknown): WaitingWithdrawal | undefined {
  const common = { petitionId: isString, slug: isString, createdAt: isNumber, completion: optional(isObject) };
  return shapedByKind<WaitingWithdrawal>(stored, {
    guest: { ...common, ticket: isObject, code: optional(isString) },
    member: { ...common, eligibleGroup: isString, identitySecret: isString, admission: optional(isObject) },
  });
}
/**
 * The withdrawals waiting for their email link, by pending id, for three days. Changed under the lock a guest's
 * notice is chosen and sent under; an account's goes with its identity.
 */
export const pendingWithdrawals = /* @__PURE__ */ deviceTable<WaitingWithdrawal>({
  prefix: "withdraw-pending:",
  sealed: true,
  decode: decodeWithdrawal,
  scope: "account",
  expiresAt: (waiting) => waiting.createdAt + MAX_PENDING_HOURS * HOUR,
  lock: GUEST_RECEIPTS_LOCK,
  ownedBy: (waiting, account) => waiting.kind === "member" && waiting.identitySecret === account.identitySecret,
});
/** The withdrawal whose link was opened last, so a reload without the link's fragment finishes it. */
export const activeWithdrawal = /* @__PURE__ */ deviceTable<{ id: string; expiresAt: number }>({
  prefix: "withdraw-active",
  sealed: true,
  decode: (stored) => shaped<{ id: string; expiresAt: number }>(stored, { id: isString, expiresAt: isNumber }),
  scope: "device",
  expiresAt: (active) => active.expiresAt,
});

/** Asks for a guest withdrawal email for this petition; `code` when the signer typed one. */
export function requestGuestWithdrawal(
  page: { petitionId: string; slug: string },
  email: string,
  morePrivate: boolean,
  code?: Uint8Array,
): Promise<"queued" | "maybe"> {
  return withWeekKey(async (epoch) => {
    const epochPublicKeySpki = epoch?.keys["guest-withdrawal"];
    if (!epoch || !epochPublicKeySpki) throw new ApiError("ticket-key-unlogged", "", 400);
    const ticket = await prepareTicketInWorker({ epochId: epoch.epochId, epochPublicKeySpki });
    const pendingId = toBase64Url(randomBytes(16));
    await pendingWithdrawals.put(pendingId, {
      kind: "guest",
      petitionId: page.petitionId,
      slug: page.slug,
      ticket: storeTicket(ticket),
      ...(code ? { code: toBase64Url(code) } : {}),
      createdAt: Date.now(),
    });
    return requestEmail(
      "/api/withdrawals/guest-email",
      { epochId: epoch.epochId, blinded: toBase64Url(ticket.blinded), email, morePrivate, pendingId },
      () => pendingWithdrawals.delete(pendingId),
    );
  });
}

/**
 * Asks for a member's withdrawal email. An identity with no entry in the group (`rejoinCommitment`) asks in the
 * same email to join again, under the week's admission key.
 */
export function requestMemberWithdrawal(
  page: { petitionId: string; slug: string; eligibleGroup: string },
  email: string,
  morePrivate: boolean,
  identitySecret: string,
  rejoinCommitment?: string,
): Promise<"queued" | "maybe"> {
  const ask = async (epoch?: EpochKey) => {
    if (rejoinCommitment && !epoch) throw new CodedError("no-epoch");
    const admission = epoch && rejoinCommitment ? await prepareAdmission(epoch, rejoinCommitment) : undefined;
    const pendingId = toBase64Url(randomBytes(16));
    await pendingWithdrawals.put(pendingId, {
      kind: "member",
      petitionId: page.petitionId,
      slug: page.slug,
      eligibleGroup: page.eligibleGroup,
      identitySecret,
      ...(admission ? { admission } : {}),
      createdAt: Date.now(),
    });
    return requestEmail(
      "/api/withdrawals/email",
      {
        email,
        pendingId,
        morePrivate,
        ...(epoch && admission ? { epochId: epoch.epochId, admissionBlinded: admission.blinded } : {}),
      },
      () => pendingWithdrawals.delete(pendingId),
    );
  };
  return rejoinCommitment ? withWeekKey(ask) : ask();
}

/** Keeps what the link brought: the page has already taken it out of the address, so a reload has only this. */
export async function saveGuestWithdrawalCredential(pendingId: string, credential: GuestCredential): Promise<boolean> {
  // Under the lock the notice is chosen and sent under (the table's), so it never overwrites a body another
  // tab chose.
  let kept = false;
  await pendingWithdrawals.update(pendingId, (stored) => {
    const pending = guestWithdrawal(stored);
    if (!pending) return stored;
    kept = true;
    return {
      ...pending,
      completion: { ...pending.completion, signature: credential.signature, mailboxKey: credential.mailboxKey },
    };
  });
  return kept;
}

/**
 * Sends the notice for a kept link. "needs-code": no code was typed and this mailbox has no receipt for the
 * petition here; nothing is sent, and the email's ticket can still be used with a code (`typedCode`).
 * `wait` runs before sending, once the secret is known.
 */
export async function withdrawWithGuestLink(
  pendingId: string,
  wait: () => Promise<void>,
  typedCode?: Uint8Array,
): Promise<"notice-sent" | "needs-code" | "gone"> {
  // One notice per link (see the header): a body another tab chose first is sent, even with a different code.
  const chosen = await exclusive(GUEST_RECEIPTS_LOCK, () => chooseNotice(pendingId, typedCode));
  if (typeof chosen === "string") return chosen;
  await wait();
  return exclusive(GUEST_RECEIPTS_LOCK, async () => {
    const sent = guestWithdrawal(await pendingWithdrawals.get(pendingId))?.completion?.body;
    // Another tab sent the notice meanwhile, and this one has nothing left to send.
    if (!sent) return "gone";
    await postUniform("/api/withdrawals/guest", sent, "received").catch(async (error: unknown) => {
      // Refused for good: sending it again cannot help.
      if (refusal(WITHDRAWAL, error) === "final") await pendingWithdrawals.delete(pendingId);
      throw error;
    });
    // The receipt whose secret the notice carried goes with any body still waiting, so that signature is never sent after
    // its withdrawal. The body goes first: the receipt finds it again, so a cut-short cleanup is finished by the next try.
    for (const item of await receiptsOn(chosen.mailboxKey, sent.petitionId))
      if (item.receipt.secret === sent.secret) {
        await pendingSignatures.delete(item.receipt.pendingId);
        await forgetGuestReceipt(item.key);
      }
    await pendingWithdrawals.delete(pendingId);
    return "notice-sent" as const;
  });
}

/** This mailbox's receipts on one petition, on this browser. */
async function receiptsOn(mailboxKey: Uint8Array, petitionId: string) {
  return (await openGuestReceipts(mailboxKey)).filter((item) => item.receipt.petitionId === petitionId);
}

/** The notice a kept link sends: the one saved already, or one made now from the typed code or a receipt. */
async function chooseNotice(
  pendingId: string,
  typedCode: Uint8Array | undefined,
): Promise<{ mailboxKey: Uint8Array } | "needs-code" | "gone"> {
  const pending = guestWithdrawal(await pendingWithdrawals.get(pendingId));
  const completion = pending?.completion;
  if (!pending || !completion) return "gone";
  const mailboxKey = fromBase64Url(completion.mailboxKey);
  if (completion.body !== undefined) return { mailboxKey };
  const secret = typedCode
    ? toBase64Url(typedCode)
    : (pending.code ?? (await receiptsOn(mailboxKey, pending.petitionId))[0]?.receipt.secret);
  if (!secret) return "needs-code";
  const key = (await epochKeyById(pending.ticket.epochId))?.keys["guest-withdrawal"];
  if (!key) throw new ApiError("ticket-key-unlogged", "", 400);
  const ticket = restoreBlinding(pending.ticket.epochId, pending.ticket);
  const signature = await finalizeBlindedTokenInWorker(ticket, key, fromBase64Url(completion.signature));
  const body: GuestNoticeBody = { petitionId: pending.petitionId, ticket: redeemedTicket(ticket, signature), secret };
  // Kept before it is first sent: a retry after a lost answer sends exactly the same notice.
  await pendingWithdrawals.put(pendingId, { ...pending, completion: { ...completion, body } });
  return { mailboxKey };
}
