// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What the browser needs of the pack: its validators and normalisers, without its catalog, texts or data. */
import { createFieldRegistry } from "@petitions/core/region";
import { NORMALIZERS } from "./normalizers.ts";
import { VALIDATORS } from "./validators.ts";

export const browserRegion = { registry: createFieldRegistry(VALIDATORS, NORMALIZERS) };
