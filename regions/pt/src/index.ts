// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Region pack: Portugal. Everything specific to it lives here; the core knows none of it. */
import { createFieldRegistry, type RegionPack } from "@petitions/core/region";
import { FIELD_CATALOG, DEFAULT_FIELD_IDS } from "./fields.ts";
import { ADDRESS_PARTS } from "./address.ts";
import { ELECTORAL_AREA_CATALOG, ELECTORAL_AREA_LEVELS, ELECTORAL_AREA_TARGET_KEY } from "./areas.ts";
import electoralAreas from "../data/areas/pt-caop-2025.json" with { type: "json" };
import { NORMALIZERS } from "./normalizers.ts";
import { RECIPIENTS, AR_MILESTONES } from "./recipients.ts";
import { UNDERTAKINGS } from "./undertaking.ts";
import { VALIDATORS } from "./validators.ts";

export { browserRegion } from "./browser.ts";

export type { RegionPack };

export const portugal: RegionPack = {
  id: "pt",
  version: "1.0.0",
  timeZone: "Europe/Lisbon",
  registry: {
    ...createFieldRegistry(VALIDATORS, NORMALIZERS, FIELD_CATALOG),
    areaCatalog: (id) =>
      id === ELECTORAL_AREA_CATALOG
        ? { levels: ELECTORAL_AREA_LEVELS, areas: electoralAreas, targetKey: ELECTORAL_AREA_TARGET_KEY }
        : undefined,
    addressParts: () => ADDRESS_PARTS,
  },
  defaultFieldIds: DEFAULT_FIELD_IDS,
  recipients: RECIPIENTS,
  suggestedMilestones: AR_MILESTONES,
  undertakings: UNDERTAKINGS,
  guidePath: "/ajuda/lei-das-peticoes",
  guideFile: new URL("../guides/como-cumprir-a-lei-portuguesa-das-peticoes.md", import.meta.url),
  defaultExemptDomains: [
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "outlook.pt",
    "hotmail.com",
    "hotmail.pt",
    "live.com",
    "live.com.pt",
    "msn.com",
    "yahoo.com",
    "yahoo.com.br",
    "ymail.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "sapo.pt",
    "netcabo.pt",
    "clix.pt",
    "iol.pt",
    "aeiou.pt",
    "portugalmail.pt",
    "protonmail.com",
    "proton.me",
    "gmx.com",
    "gmx.net",
    "aol.com",
  ],
  officialPetitionLinks: [
    {
      label: {
        "pt-PT": "Assembleia da República: o direito de petição",
        mwl: "Assembleia de la República: l dreito de petiçon",
        en: "Assembly of the Republic: the right of petition",
      },
      url: "https://www.parlamento.pt/Cidadania/Paginas/DireitoPeticao.aspx",
    },
    {
      label: {
        "pt-PT": "Assembleia da República: portal de participação (petições oficiais)",
        mwl: "Assembleia de la República: portal de participaçon (petiçones oufeciales)",
        en: "Assembly of the Republic: participation portal (official petitions)",
      },
      url: "https://participacao.parlamento.pt/",
    },
  ],
};

export { FIELD_CATALOG, NORMALIZERS, VALIDATORS, RECIPIENTS };
export * from "./validators.ts";
export * from "./normalizers.ts";
export { portugal as region };
