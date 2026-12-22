// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sends a report (pages/report.ts): one of the account's report slots for the day, proved with the same
 * anonymous membership proof as a signature. A slot another device used is skipped with the same
 * challenge; a new day asks for a new challenge; when every slot is used the report waits for tomorrow.
 */
import { DAY, MEMBERS_GROUP } from "@petitions/core/constants";
import { fromBase64Url, reportMessage, reportScope } from "@petitions/crypto";
import { ApiError, CodedError, post } from "../site/api.ts";
import type { UnlockedAccount } from "../account/index.ts";
import { dayStartMs, deviceTable, isNumber, isString, shaped } from "../site/device-tables.ts";
import { noteSignature } from "../site/identified.ts";
import type { BasePageData } from "../site/page.ts";
import { commitmentFor } from "../membership/prover.ts";
import { inGroup, proveMembership } from "../membership/groups.ts";

/**
 * The next slot this device believes is free today, by account; another device's reports are found by trying.
 * It names its account and the day reports were filed, so it goes a week after that day.
 */
export const reportSlots = /* @__PURE__ */ deviceTable<{ day: string; next: number }>({
  prefix: "report-slot:",
  sealed: true,
  decode: (stored) => shaped<{ day: string; next: number }>(stored, { day: isString, next: isNumber }),
  scope: "account",
  expiresAt: (hint) => dayStartMs(hint.day) + 7 * DAY,
});
async function nextReportSlotHint(accountId: string, day: string): Promise<number> {
  const stored = await reportSlots.get(accountId).catch(() => undefined);
  return stored?.day === day ? stored.next : 0;
}

/**
 * Files a report with a membership proof, trying the account's report slots for the day in turn. Throws a
 * `CodedError`: `report-rejoin` when the identity is not in the group, `report-limit` when every slot is used.
 */
export async function sendReport(
  page: Pick<BasePageData, "treeDepth" | "artifacts"> & { reportsPerDay: number },
  unlocked: UnlockedAccount,
  report: { slug: string; reason: string; details: string },
  onProgress: (percent: number) => void = () => undefined,
): Promise<void> {
  const identitySecret = fromBase64Url(unlocked.keyring.identitySecret);
  const commitment = await commitmentFor(identitySecret);
  if (!(await inGroup(MEMBERS_GROUP, commitment))) throw new CodedError("report-rejoin");
  let { challenge, day } = await post<{ challenge: string; day: string }>("/api/reports/challenge", {}, true);
  let dayChanged = false;
  for (let slot = await nextReportSlotHint(unlocked.accountId, day); slot < page.reportsPerDay; slot++) {
    const statement = {
      identitySecret,
      scope: await reportScope(day, slot),
      message: await reportMessage(report.slug, report.reason, report.details, fromBase64Url(challenge)),
    };
    const proof = await proveMembership(MEMBERS_GROUP, commitment, statement, page, onProgress);
    try {
      // Like a signature: identified background work (check-in, drafts) waits out the window after this send.
      await noteSignature();
      await post(
        "/api/reports",
        { petition: report.slug, reason: report.reason, details: report.details, day, slot, challenge, proof },
        true,
      );
      await reportSlots.put(unlocked.accountId, { day, next: slot + 1 }).catch(() => undefined);
      return;
    } catch (error) {
      // Used from another device: the next slot, with the same challenge.
      if (error instanceof ApiError && error.code === "report-slot-used") continue;
      // Midnight passed: a fresh challenge names the new day. Once: midnight does not pass twice in one report.
      if (error instanceof ApiError && error.code === "report-day-changed" && !dayChanged) {
        dayChanged = true;
        ({ challenge, day } = await post<{ challenge: string; day: string }>("/api/reports/challenge", {}, true));
        slot = (await nextReportSlotHint(unlocked.accountId, day)) - 1;
        continue;
      }
      throw error;
    }
  }
  await reportSlots.put(unlocked.accountId, { day, next: page.reportsPerDay }).catch(() => undefined);
  throw new CodedError("report-limit");
}
