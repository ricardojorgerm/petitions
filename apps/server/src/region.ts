// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The region pack the site is configured for, loaded from `regions/<site.region>`, as the build loads the
 * pack's browser code from the same folder. The pack in that folder must carry the configured id, so the
 * configuration, the folder and the documents the site publishes never name different regions.
 */
import { existsSync } from "node:fs";
import type { RegionPackInfo } from "@petitions/core";
import { REGION_ID } from "@petitions/core/constants";
import type { RegionPack } from "@petitions/core/region";

const installedRegions = new URL("../../../regions/", import.meta.url);

/** The pack installed under `regions/<region>`. Throws when it is not installed or exports a pack for another region. */
export async function loadRegionPack(region: string, regions: URL = installedRegions): Promise<RegionPack> {
  const entry = new URL(`${region}/src/index.ts`, regions);
  if (!REGION_ID.test(region) || !existsSync(entry)) throw new Error(`region pack "${region}" is not installed`);
  const { region: pack } = (await import(entry.href)) as { region?: RegionPack };
  if (pack?.id !== region)
    throw new Error(`regions/${region} exports the pack "${String(pack?.id)}" as its region, not "${region}"`);
  return pack;
}

/** What the core reads of the pack: its identity, its undertakings, its exempt providers and its default zone. */
export function regionPackInfo(region: RegionPack): RegionPackInfo {
  return {
    id: region.id,
    version: region.version,
    undertakingText: (version) => region.undertakings[version],
    defaultExemptDomains: region.defaultExemptDomains,
    timeZone: region.timeZone,
  };
}
