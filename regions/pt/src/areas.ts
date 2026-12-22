// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * CAOP code prefixes identify districts or islands (2 characters), municipalities (4) and parishes (6).
 * The browser validates codes without loading the names in `data/areas/`.
 */
import type { AreaLevel } from "@petitions/core/field-model";

export const ELECTORAL_AREA_CATALOG = "pt-caop-2025";

export const ELECTORAL_AREA_LEVELS: readonly AreaLevel[] = [
  { id: "district", labelKey: "pt.area.district", codeLength: 2 },
  { id: "municipality", labelKey: "pt.area.municipality", codeLength: 4, collect: true },
  { id: "parish", labelKey: "pt.area.parish", codeLength: 6, collect: true },
];

/** The hint shown to an author who may require one municipality or parish. */
export const ELECTORAL_AREA_TARGET_KEY = "pt.area.target";
