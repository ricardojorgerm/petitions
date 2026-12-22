// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The sweep deletes expired records from every device table but cannot guarantee secure erasure offline. */
import { sweepDeviceTables } from "./device-tables.ts";

export const sweepDevicePrivacy = (now = Date.now()): Promise<void> => sweepDeviceTables(now);

/** Private pages run deletion while foregrounded as well as at startup; it stops when the page is left. */
export function startPrivacyCleanup(): void {
  void sweepDevicePrivacy().catch(() => undefined);
  const timer = setInterval(() => {
    void sweepDevicePrivacy().catch(() => undefined);
  }, 60_000);
  window.addEventListener("pagehide", () => clearInterval(timer), { once: true });
}

/**
 * On a private page, from its own script: what it showed of receipts goes when the page is left, and a copy
 * restored from the back-forward cache is reloaded rather than shown again. Not left to the shared sweep script,
 * which loads later.
 */
export function guardPrivatePage(): void {
  window.addEventListener(
    "pagehide",
    () => {
      document.getElementById("receipt-list")?.replaceChildren();
      document.getElementById("done")?.replaceChildren();
    },
    { once: true },
  );
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
}
