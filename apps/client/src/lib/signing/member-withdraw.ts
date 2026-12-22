// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An account's withdrawal: a proof over a cookie-less single-use challenge, answered alike whether or not it signed.
 * From an email link its body is kept before it is first sent, and sent again unchanged after a lost answer.
 */
import { fromBase64Url, fromHex, signingScope, toBase64Url, withdrawalMessage } from "@petitions/crypto";
import type { Translator } from "@petitions/core/i18n";
import { refusal, WITHDRAWAL } from "./attempts.ts";
import { pendingWithdrawals, type PendingWithdrawal } from "./guest-withdraw.ts";
import { withdrawalVersion } from "./petition-check.ts";
import { errorCode, post, postUniform, retryOnCode } from "../site/api.ts";
import { progress } from "../site/dom.ts";
import type { BasePageData } from "../site/page.ts";
import { commitmentFor } from "../membership/prover.ts";
import { proveMembership } from "../membership/groups.ts";

export type WithdrawalPage = Pick<BasePageData, "treeDepth" | "artifacts"> & {
  petitionId: string;
  eligibleGroup: string;
};

/** Proves and sends a notice; `keepBody` is handed the exact body before it is sent. */
export async function withdrawSignature(
  page: WithdrawalPage,
  identitySecretText: string,
  t: Translator,
  keepBody?: (body: unknown) => Promise<void>,
): Promise<void> {
  // The version from the log, never from the document: a hidden petition's text is not served, and anyone
  // who signed may still withdraw.
  const version = await withdrawalVersion(page.petitionId);
  if (!version) throw new Error("not logged");
  const identitySecret = fromBase64Url(identitySecretText);
  try {
    const commitment = await commitmentFor(identitySecret);
    // A first proof downloads the proving files and can outlast its challenge: once more, with a new one.
    return await retryOnCode(["challenge-invalid"], 2, async () => {
      const { challenge } = await post<{ challenge: string }>("/api/withdrawals/challenge", {}, true);
      const message = await withdrawalMessage(page.petitionId, fromHex(version), fromBase64Url(challenge));
      const statement = { identitySecret, message, scope: await signingScope(page.petitionId) };
      const proof = await proveMembership(page.eligibleGroup, commitment, statement, page, (percent) =>
        progress(percent, t.t("sign.preparing", { percent: Math.round(percent) })),
      );
      const body = { petitionId: page.petitionId, challenge: toBase64Url(fromBase64Url(challenge)), proof };
      await keepBody?.(body);
      await postUniform("/api/withdrawals", body, "received");
    });
  } finally {
    identitySecret.fill(0);
  }
}

/** Sends the notice a kept email link asks for: its kept body again, or a new one made by `fresh`. */
export async function sendMemberNotice(
  pendingId: string,
  pending: PendingWithdrawal,
  fresh: (keepBody: (body: unknown) => Promise<void>) => Promise<void>,
): Promise<void> {
  const completion = (pending.completion ??= {});
  const keep = async (body?: unknown) => {
    completion.body = body;
    await pendingWithdrawals.put(pendingId, pending);
  };
  try {
    if (completion.body === undefined) await fresh(keep);
    else
      await postUniform("/api/withdrawals", completion.body, "received").catch(async (error: unknown) => {
        // A kept challenge expires within minutes. The site refuses one only for a notice not filed (an exact retry
        // of a filed one is recognised first): a new proof goes instead.
        if (errorCode(error) !== "challenge-invalid") throw error;
        await keep(undefined);
        await fresh(keep);
      });
  } catch (error) {
    // Refused for good: sending it again cannot help.
    if (refusal(WITHDRAWAL, error) === "final") await pendingWithdrawals.delete(pendingId);
    throw error;
  }
  await pendingWithdrawals.delete(pendingId);
}
