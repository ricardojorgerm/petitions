// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Local image and flyer generation, loaded only after an explicit sharing action. */
import { readPageData, type BasePageData } from "../lib/site/page.ts";
import { bindRichSharing } from "../lib/sharing/assets.ts";
const { t } = readPageData<BasePageData>();
bindRichSharing(t);
