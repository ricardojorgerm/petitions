// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { plural, type Translator } from "@petitions/core/i18n";

/**
 * When the petition closes (today, or in N days): the one rule for the page, the cards' chips and the share card.
 * `days` is whole calendar days from today to the last signing day (today counts as 0).
 */
export function closesText(t: Translator, days: number): string {
  return days <= 0 ? t.t("petition.closesToday") : plural(t, "petition.closesIn", days, { days });
}
