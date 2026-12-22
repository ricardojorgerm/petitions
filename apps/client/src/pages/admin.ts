// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administration section of the account page, its own module loaded only for the administrator so ordinary visitors
 * download none of it. Every decision is one passkey prompt bound to the whole action. Report text is untrusted and
 * only ever set as text.
 */
import { createTranslator } from "@petitions/core/i18n";
import { get, PageNotice } from "../lib/site/api.ts";
import { byId, element, show, withBusy, status } from "../lib/site/dom.ts";
import { settingsPanel } from "./admin/settings.ts";
import {
  cachedUnlocked,
  prepareAdministratorHandoff,
  sendAdministratorHandoff,
  type AdministratorHandoff,
} from "../lib/account/index.ts";
import { card, data, report, statusInfo, t, useStatus, useTranslator, type AdminStatus } from "./admin/context.ts";
import { logPanel, petitionsPanel, queuePanel } from "./admin/panels.ts";
import { TABS, placeFromHash, sections, tabs, type Tab } from "./admin/tabs.ts";

const root = byId("admin");

function setup(): void {
  let pending: AdministratorHandoff | undefined;
  const button = element("button", { type: "button" }, t.t("admin.setup.button"));
  const box = byId("admin-recovery-box");
  button.addEventListener("click", async () => {
    // Held until the answer: a second click while the first is under way would prepare another code and
    // send it after the first was installed, so the code shown would not be the one kept.
    await withBusy(button, async () => {
      try {
        const unlocked = await cachedUnlocked();
        // This tab's unlock has expired: say so rather than do nothing.
        if (!unlocked) throw new PageNotice(t.t("account.locked"));
        pending ??= await prepareAdministratorHandoff(unlocked, data.rpId);
        await sendAdministratorHandoff(pending);
        byId("admin-recovery-code").textContent = pending.code;
        show(box);
        status(t.t("admin.setup.done"), "ok", "admin-status");
        button.remove();
      } catch (error) {
        // A lost answer is retried with exactly the same request: the site accepts the same new code again.
        report(error);
        if (pending) status(t.t("admin.setup.retry"), "warn", "admin-status");
      }
    });
  });
  root.append(
    element("h2", { id: "admin-title" }, t.t("admin.title")),
    card(t.t("admin.setup.title"), element("p", {}, t.t("admin.setup.intro")), button, box),
  );
}

async function showAdministrationTabs(): Promise<void> {
  // Read before any tab shows: showing one rewrites the address.
  const place = placeFromHash();
  const builders: Record<Tab, () => Promise<HTMLElement>> = {
    queue: () => queuePanel(place.section),
    petitions: petitionsPanel,
    log: logPanel,
    settings: () => settingsPanel(),
  };
  tabs.list.setAttribute("aria-label", t.t("admin.title"));
  const panels = new Map(TABS.map((name) => [name, tabs.add(name, t.t(`admin.tab.${name}`))]));
  root.append(element("h2", { id: "admin-title" }, t.t("admin.title")), tabs.list, tabs.panels);
  tabs.select(place.tab);
  window.addEventListener("hashchange", () => {
    if (!location.hash.startsWith("#admin")) return;
    const next = placeFromHash();
    tabs.select(next.tab);
    if (next.tab === "queue" && next.section) sections.select(next.section);
  });
  // Each panel loads on its own; one that fails says so without hiding the others.
  await Promise.all(
    TABS.map(async (name) => {
      try {
        panels.get(name)!.append(await builders[name]());
      } catch (error) {
        panels.get(name)!.append(element("p", {}, t.t("admin.panel.failed")));
        report(error);
      }
    }),
  );
}

async function main(): Promise<void> {
  useStatus(await get<AdminStatus>("/api/account/admin/status"));
  if (!statusInfo.setupPending && !statusInfo.administrator) return;
  // The section's own strings come from the administration API, not the public page.
  useTranslator(
    createTranslator(data.locale, await get<Record<string, string>>("/api/account/admin/messages"), data.messages),
  );
  // The menu link exists only here, in the administrator's own module: other accounts' pages never mention it.
  const link = element("a", { href: "#admin" }, t.t("admin.title"));
  if (location.hash.startsWith("#admin")) link.setAttribute("aria-current", "page");
  document.querySelector(".account-menu")?.prepend(link);
  root.append(element("div", { id: "admin-status", role: "status", "aria-live": "polite" }));
  if (statusInfo.setupPending) setup();
  else await showAdministrationTabs();
}

void main().catch(report);
