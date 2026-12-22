// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The Portuguese address block places the postal code and town above the country and omits the street. */
import type { AddressPart } from "@petitions/core/field-model";

/** The country an address is in unless the signer says otherwise. */
export const DEFAULT_COUNTRY = "Portugal";

/** NNNN-NNN, or with a space. The first digit is the postal region, 1 to 9. */
export const POSTAL_CODE = "[1-9]\\d{3}[\\p{Zs}\\p{Pd}]\\d{3}";

export const ADDRESS_PARTS: readonly AddressPart[] = [
  { id: "postcode", labelKey: "pt.address.postcode", autocomplete: "postal-code", line: 1, pattern: POSTAL_CODE },
  { id: "town", labelKey: "pt.address.town", autocomplete: "address-level2", line: 1 },
  { id: "country", labelKey: "pt.address.country", autocomplete: "country-name", line: 2, default: DEFAULT_COUNTRY },
];
