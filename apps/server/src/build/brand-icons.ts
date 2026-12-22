// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The site's icons, drawn at build time in its colours (`packages/core/src/brand.ts`, or the config's): the SVG
 * favicon (which follows the device's light or dark setting, as the pages do) and the PNG icons for tabs, the home
 * screen and installed apps. Nothing here types a colour: change them, rebuild, and every icon follows. An
 * operator's logo (`site.logo`) or small mark (`site.icon`) takes the mark's place; Safari's pinned-tab mask then goes
 * unused (layout.ts).
 */
import { Resvg } from "@resvg/resvg-js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAND, MARK_STROKE, SIGNING_MARK, type BrandColours } from "@petitions/core/brand";
import type { BrandFiles } from "../brand-files.ts";

/** The signing hand on the accent tile. A radius of zero gives a full-bleed square. */
function signingTileSvg(options: { accent: string; radius: number; stroke: number; scale?: number }): string {
  const { accent, radius, stroke, scale = 1 } = options;
  const transform = scale === 1 ? "" : ` transform="translate(16 16) scale(${scale}) translate(-16 -16)"`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="${radius}" fill="${accent}"/>` +
    `<path d="${SIGNING_MARK}" fill="none" stroke="#fff" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"${transform}/>` +
    `</svg>`
  );
}

/** The favicon: the same mark, lighter on a dark tab bar. */
function faviconSvg({ light, dark }: BrandColours): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<style>.tile{fill:${light.accent}}.mark{stroke:#fff}` +
    `@media (prefers-color-scheme:dark){.tile{fill:${dark.accent}}.mark{stroke:${dark.buttonText}}}</style>` +
    `<rect class="tile" width="32" height="32" rx="7"/>` +
    `<path class="mark" d="${SIGNING_MARK}" fill="none" stroke-width="${MARK_STROKE}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>\n`
  );
}

/**
 * The operator's logo centred on the same canvas at `scale`, on a white square where `opaque` (home screens fill
 * what is transparent with black).
 */
function logoTileSvg(logo: Uint8Array, scale: number, opaque = false): string {
  const side = 32 * scale;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    (opaque ? `<rect width="32" height="32" fill="#fff"/>` : "") +
    `<image x="${(32 - side) / 2}" y="${(32 - side) / 2}" width="${side}" height="${side}" ` +
    `href="data:image/svg+xml;base64,${Buffer.from(logo).toString("base64")}"/></svg>`
  );
}

const png = (svg: string, size: number) => new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();

/** The PNG icons: each one's size, how the built-in mark is drawn, and how an operator's image sits on its canvas. */
const ICONS: readonly (readonly [
  string,
  number,
  { radius: number; stroke: number; scale?: number },
  number,
  boolean?,
])[] = [
  ["favicon-16.png", 16, { radius: 7, stroke: 2 }, 1],
  ["favicon-32.png", 32, { radius: 7, stroke: MARK_STROKE }, 1],
  ["icon-192.png", 192, { radius: 7, stroke: MARK_STROKE }, 1],
  ["icon-512.png", 512, { radius: 7, stroke: MARK_STROKE }, 1],
  // Home-screen and installed-app icons are full-bleed: the platform rounds the corners; the maskable one
  // keeps the mark inside the central safe zone.
  ["apple-touch-icon.png", 180, { radius: 0, stroke: MARK_STROKE }, 0.8, true],
  ["icon-maskable-512.png", 512, { radius: 0, stroke: 2, scale: 0.75 }, 0.6, true],
];

/**
 * Writes the favicon and the PNG icons into the static folder. An icon comes from the operator's images where there
 * are any: up to 64 pixels from the small mark (`site.icon`) before the logo, larger ones from the logo.
 */
export function writeBrandIcons(directory: string, { logo, icon, colours }: BrandFiles): void {
  const own = (size: number) => ((size <= 64 && icon) || logo)?.svg;
  const drawn = colours?.drawn ?? BRAND;
  const { accent } = drawn.light;
  // The tab's icon is a vector, shown at 16 to 32 pixels.
  writeFileSync(join(directory, "favicon.svg"), own(32) ?? faviconSvg(drawn));
  if (!logo && !icon)
    writeFileSync(
      join(directory, "mask-icon.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="${SIGNING_MARK}" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>\n`,
    );
  for (const [file, size, builtIn, scale, opaque] of ICONS) {
    const image = own(size);
    const svg = image ? logoTileSvg(image, scale, opaque) : signingTileSvg({ accent, ...builtIn });
    writeFileSync(join(directory, file), png(svg, size));
  }
}
