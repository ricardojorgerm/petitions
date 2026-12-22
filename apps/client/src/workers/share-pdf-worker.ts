// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/**
 * Loaded only when a visitor asks for the printable flyer: fetches the site's own font files and logo (the same
 * generic files every page uses, nothing about the petition) and draws the A5 page (views/flyer-pdf.ts).
 * Nothing leaves the device.
 */
import { trueTypeKit } from "../views/truetype.ts";
import { flyerFontFiles, flyerPdf, type FlyerFontFiles, type FlyerImages, type FlyerSpec } from "../views/flyer-pdf.ts";
import { BRAND_PICTURES, type SiteBrand } from "@petitions/rendering";
import { serveOperations, transferBytes } from "./messaging.ts";
import { publicFetch } from "./site-fetch.ts";

export interface FlyerOperations {
  flyer: { request: { spec: FlyerSpec }; result: Uint8Array };
}

/** A file of the site's, as bytes. */
async function siteFile(path: string): Promise<Uint8Array> {
  const response = await publicFetch(path);
  if (!response.ok) throw new Error();
  return new Uint8Array(await response.arrayBuffer());
}

/** The TrueType files, or undefined when any of them cannot be had (the standard fonts then stand in). */
async function fontFiles(brand: SiteBrand): Promise<FlyerFontFiles | undefined> {
  try {
    const entries = await Promise.all(
      Object.entries(flyerFontFiles(brand)).map(async ([face, path]) => [face, await siteFile(path)] as const),
    );
    return Object.fromEntries(entries) as unknown as FlyerFontFiles;
  } catch {
    return undefined;
  }
}

serveOperations<FlyerOperations>(
  {
    flyer: async ({ spec }) => {
      const [files, ...pngs] = await Promise.all([
        fontFiles(spec.brand),
        ...BRAND_PICTURES.map((key) => spec.brand[key] && siteFile(spec.brand[key].src)),
      ]);
      const images = Object.fromEntries(BRAND_PICTURES.map((key, index) => [key, pngs[index]])) as FlyerImages;
      try {
        return await flyerPdf(spec, files && { files, fontkit: trueTypeKit }, images);
      } catch (error) {
        // A font file that does not parse still leaves a flyer, in the standard fonts.
        if (!files) throw error;
        return flyerPdf(spec, undefined, images);
      }
    },
  },
  transferBytes,
);
