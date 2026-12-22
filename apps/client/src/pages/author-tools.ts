// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The petition page's author tools, loaded only on a device that wrote this petition. */
import { loadPageData, type BasePageData } from "../lib/site/page.ts";
import { startAuthorTools } from "../lib/petitions/author-tools.ts";
const data = loadPageData<BasePageData & { petitionId: string }>();
void startAuthorTools(data.locale, data.petitionId);
