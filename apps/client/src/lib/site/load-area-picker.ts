// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { loadPageScript } from "./page-script.ts";

/** Load the optional area picker using the build manifest's integrity hash. */
export const loadAreaPicker = (): void => void loadPageScript("area-picker-script");

/** Load the address boxes: at once, since a form that has them shows nothing of the address until then. */
export const loadAddressBlock = (): void => void loadPageScript("address-block-script");
