// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The report form: the reporter unlocks their account here and proves membership as for a signature. */
import { identifiedRecently } from "../lib/site/identified.ts";
import { loadDevicePrivacy } from "../lib/site/load-device-privacy.ts";
// The server's own reading of an address: the proof binds the slug, so both must agree.
import { slugFromReference } from "@petitions/core/slugs";
import { errorCode, errorMessage, PageNotice } from "../lib/site/api.ts";
import { byId, hide, progress, withBusy, show, status } from "../lib/site/dom.ts";
import { readPageData } from "../lib/site/page.ts";
import { cachedUnlocked, hasDeviceCopy, signIn, unlockOnDevice, type UnlockedAccount } from "../lib/account/index.ts";
import { sendReport } from "../lib/moderation/report.ts";

import type { ReportData } from "@petitions/rendering";

const { data, t } = readPageData<ReportData>();
loadDevicePrivacy();

// The requirement is explained up front. A device that already holds an account goes straight to the
// form; any other visitor can still say they have one (on another device, say) and open it.
const requirement = byId("report-account");
const haveAccount = byId<HTMLButtonElement>("report-have-account");
const openForm = () => {
  hide(requirement);
  const reportForm = byId<HTMLFormElement>("report-form");
  reportForm.hidden = false;
};
haveAccount.hidden = false;
haveAccount.addEventListener("click", () => {
  openForm();
  byId<HTMLInputElement>("petition").focus();
});
void Promise.all([cachedUnlocked(), hasDeviceCopy()]).then(([cached, copy]) => {
  if (cached || copy) openForm();
});

const form = document.getElementById("report-form") as HTMLFormElement | null;
const button = document.getElementById("report-send") as HTMLButtonElement | null;

form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!button || !form.reportValidity()) return;
  const fields = new FormData(form);
  const report = {
    slug: slugFromReference(String(fields.get("petition") ?? "")),
    reason: String(fields.get("reason") ?? "other"),
    details: String(fields.get("details") ?? ""),
  };
  await withBusy(button, async () => {
    try {
      status(t.t("auth.waiting"));
      let unlocked: UnlockedAccount | undefined;
      try {
        unlocked = await unlockOnDevice(data.rpId);
        // No copy of the account here: signing in is an identified moment, which the report must then wait out.
        if (!unlocked && confirm(t.t("report.signInWait"))) unlocked = await signIn(data.rpId);
      } catch (error) {
        // A cancelled or impossible passkey prompt says so plainly; otherwise the account could not be opened.
        status(error instanceof PageNotice ? error.message : t.t("report.noAccount"), "error");
        return;
      }
      if (!unlocked) {
        status("");
        return;
      }
      // Right after an identified request the report would follow it: the same rule as a signature.
      if (await identifiedRecently()) {
        status(t.t("report.later"), "info");
        return;
      }
      status("");
      await sendReport(data, unlocked, report, (percent) =>
        progress(percent, t.t("report.preparing", { percent: Math.round(percent) })),
      );
      hide(byId("proof-progress"));
      hide(form);
      show(byId("report-done"));
      byId("report-done").focus();
    } catch (error) {
      hide(byId("proof-progress"));
      const code = errorCode(error);
      const key = code ? `error.${code}` : "";
      status(key && t.t(key) !== key ? t.t(key) : errorMessage(error, t), "error");
    }
  });
});
