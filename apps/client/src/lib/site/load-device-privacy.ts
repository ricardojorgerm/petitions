// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * For pages that sweep device storage: guards the page now, from its own script, and loads the shared privacy sweep.
 */
import { loadPageScript } from "./page-script.ts";
import { guardPrivatePage } from "./retention.ts";

export function loadDevicePrivacy(): void {
  guardPrivatePage();
  void loadPageScript("device-privacy-script");
}
