// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Public PNGs rendered on the server with the bundled font, with no network or visitor-specific data: the
 * share card (its layout is shared with the browser, packages/rendering/src/social-card.ts) and the QR code.
 */
import { renderAsync } from "@resvg/resvg-js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { qrOutlinePath, socialCardSvg, type CardShape, type SocialCardInput, html } from "@petitions/rendering";
import { servedBrandFiles, drawnBrand, type BrandFiles } from "../brand-files.ts";
import qrcode from "qrcode-generator";
import { inTurns } from "@petitions/core/turns";

/** Public Sans (Regular, Bold) and the wordmark's Libre Caslon Text Bold: the same files the browser loads. */
const FONTS = ["PublicSans-Regular.ttf", "PublicSans-Bold.ttf", "LibreCaslonText-Bold.ttf"].map((file) =>
  fileURLToPath(new URL(`../../static/fonts/${file}`, import.meta.url)),
);
const options = { font: { loadSystemFonts: false, fontFiles: FONTS, defaultFontFamily: "Public Sans" } };
const cache = new Map<string, Promise<Uint8Array>>();
/** Two drawings at a time, and eight that may wait their turn. */
const drawingTurn = inTurns(2, 8);

/**
 * The PNG of an SVG. Drawing runs two at a time on Node's shared thread pool, so a run of different images leaves it
 * free for file reads and lookups. A recent image is kept and one being drawn is shared; a failed drawing is not kept.
 */
function renderPng(svg: string, background?: string, fonts: readonly string[] = []): Promise<Uint8Array> {
  const key = `${background ?? ""}|${svg}`;
  const kept = cache.get(key);
  if (kept) return kept;
  // Font files only: the native rasterizer takes no font bytes, and drops every font setting when given them.
  const drawing = { font: { ...options.font, fontFiles: [...FONTS, ...fonts] } };
  const png = drawingTurn(async () =>
    (await renderAsync(svg, background ? { ...drawing, background } : drawing)).asPng(),
  );
  png.catch(() => cache.get(key) === png && cache.delete(key));
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(key, png);
  return png;
}

/**
 * What a PNG depends on besides its SVG: the rasterizer's version and the font files. A change to either is
 * another image, so it is another validator.
 */
const RASTER_IDENTITY = (() => {
  const hash = createHash("sha256").update(createRequire(import.meta.url)("@resvg/resvg-js/package.json").version);
  for (const file of FONTS) hash.update(readFileSync(file));
  return hash.digest();
})();

/**
 * The share card in one shape: its validator, and the PNG drawn only when asked for. The SVG holds everything
 * the card draws (the card's content, the shape, the layout's code and the images), so with the font files the
 * validator is known without drawing: a conditional request for the image a browser already has costs no rasterizing.
 */
export function socialCard(
  input: SocialCardInput,
  shape: CardShape = "wide",
  files: BrandFiles = {},
): { validator: string; png(): Promise<Uint8Array> } {
  const served = servedBrandFiles(files);
  // The images travel inside the SVG; the fonts are read from their files.
  const brand = drawnBrand(files, (name) =>
    name.endsWith(".png") ? `data:image/png;base64,${Buffer.from(served[name]!).toString("base64")}` : "",
  );
  const svg = socialCardSvg(input, shape, brand);
  const fonts = [files.nameFont, files.textFont?.regular, files.textFont?.bold].filter((font) => font !== undefined);
  const hash = createHash("sha256").update(RASTER_IDENTITY);
  for (const font of fonts) hash.update(font.ttf);
  const validator = hash.update(svg).digest("base64url").slice(0, 22);
  return {
    validator,
    png: () =>
      renderPng(
        svg,
        undefined,
        fonts.map((font) => font.path),
      ),
  };
}

/** The QR code's modules, at error correction Q (a smudged or folded print still reads). */
export function qrModules(url: string): ReturnType<typeof qrcode> {
  const qr = qrcode(0, "Q");
  qr.addData(url);
  qr.make();
  return qr;
}

/**
 * The QR code as SVG: whole-pixel modules (`cell` each), a four-module quiet zone, and under the code a
 * caption saying what to do and the short address, so a printed code explains itself.
 */
export function qrSvg(
  url: string,
  caption?: { action: string; address: string; label: string; note?: string },
  cell = 24,
): string {
  const qr = qrModules(url);
  const count = qr.getModuleCount();
  const side = (count + 8) * cell;
  const height = caption ? side + (caption.note ? 200 : 150) : side;
  // The caption fits the code's width whatever its language: about 0.55em a character in this font.
  const actionSize = caption ? Math.min(44, Math.floor((side * 0.92) / (Array.from(caption.action).length * 0.55))) : 0;
  const addressSize = caption
    ? Math.min(36, Math.floor((side * 0.92) / (Array.from(caption.address).length * 0.55)))
    : 0;
  // One outline for all the dark modules: no hairline seams between neighbours when scaled or printed.
  const path = qrOutlinePath((row, col) => qr.isDark(row, col), count, 4, cell);
  return html`<svg
    xmlns="http://www.w3.org/2000/svg"
    role="img"
    ${caption ? html`aria-label="${caption.label}"` : ""}
    width="${String(side)}"
    height="${String(height)}"
    viewBox="0 0 ${String(side)} ${String(height)}"
    shape-rendering="crispEdges"
  >
    ${caption ? html`<title>${caption.label}</title>` : ""}
    <rect width="${String(side)}" height="${String(height)}" fill="#ffffff" />
    <path d="${path}" fill="#111111" />
    ${
      caption
        ? html`<g font-family="Public Sans, sans-serif" fill="#111111" text-anchor="middle">
            <text
              x="${String(side / 2)}"
              y="${String(side + 40)}"
              font-size="${String(actionSize)}"
              stroke="#111111"
              stroke-width="1.2"
              paint-order="stroke"
              >${caption.action}</text
            >
            <text x="${String(side / 2)}" y="${String(side + 104)}" font-size="${String(addressSize)}"
              >${caption.address}</text
            >
            ${
              caption.note
                ? html`<text
                    x="${String(side / 2)}"
                    y="${String(side + 160)}"
                    font-size="${String(Math.min(30, Math.floor((side * 0.92) / (Array.from(caption.note).length * 0.55))))}"
                    fill="#3d454e"
                    >${caption.note}</text
                  >`
                : ""
            }
          </g>`
        : ""
    }
  </svg>`.value;
}

/** The QR code with its caption, as a PNG at its own whole-pixel size. */
export function qrPng(svg: string): Promise<Uint8Array> {
  return renderPng(svg, "white");
}
