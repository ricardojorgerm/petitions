// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The privacy sweep as a script of its own, shared by the pages that sweep device storage: loaded after the page's
 * script, it loads every table and sweeps now and while the page is open, so the pages' own bundles carry only the
 * tables they use. A visit on which it does not load sweeps nothing; the next one does.
 */
import { useAllDeviceTables } from "./all-device-tables.ts";
import { startPrivacyCleanup } from "../lib/site/retention.ts";
import { loadPageData } from "../lib/site/page.ts";

// A bundle of its own: it reads the page's settings itself (the window after a signature decides when the sweep
// forgets that signature's time).
loadPageData();
useAllDeviceTables();
startPrivacyCleanup();
