// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The bundled fonts (SIL Open Font License), loaded on request for images drawn on the device, on a page or in a
 * worker, so they match the server's share card and look the same on every device: Public Sans for the text and
 * Libre Caslon Text Bold, or the operator's own font, for the site's name.
 */
import { textFont, type SiteBrand, type TextFont } from "@petitions/rendering";

export const BRAND_FONT = "Public Sans, system-ui, sans-serif";

interface FontFile {
  family: string;
  weight: string;
  src: string;
}
const textFiles = ({ family, regular, bold }: TextFont): readonly FontFile[] => [
  { family, weight: "400", src: regular },
  { family, weight: "700", src: bold },
];
/** The text faces and the name's. */
const brandFiles = (brand: SiteBrand): readonly FontFile[] => [
  ...textFiles(textFont(brand)),
  { family: "Libre Caslon Text", src: "/static/fonts/LibreCaslonText-Bold.ttf", ...brand.nameFont, weight: "700" },
];
const loading = new Map<string, Promise<void>>();

/** Where a loaded face goes: the page's fonts, or the worker's own. */
const fontSet = (): FontFaceSet =>
  "document" in globalThis ? document.fonts : (globalThis as unknown as { fonts: FontFaceSet }).fonts;

async function addFace({ family, weight, src }: FontFile): Promise<void> {
  const face = await new FontFace(family, `url(${src})`, { weight }).load();
  fontSet().add(face);
}

/** Loads a file once; one that does not load leaves the fallback font, which measures and draws alike. */
function loadOnce(entry: FontFile): Promise<void> {
  let pending = loading.get(entry.src);
  if (!pending) {
    pending = addFace(entry).catch(() => undefined);
    loading.set(entry.src, pending);
  }
  return pending;
}

/** Public Sans, the text face: what a delivered list is drawn in. */
export const loadTextFont = (): Promise<void> =>
  Promise.all(textFiles(textFont({})).map(loadOnce)).then(() => undefined);
export const loadBrandFonts = (brand: SiteBrand): Promise<void> =>
  Promise.all(brandFiles(brand).map(loadOnce)).then(() => undefined);

/** A same-origin file as a data address, for SVG drawn into an image (which cannot load anything). */
export async function dataUrl(src: string, type: string): Promise<string> {
  const bytes = new Uint8Array(await (await fetch(src, { signal: AbortSignal.timeout(30_000) })).arrayBuffer());
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${type};base64,${btoa(binary)}`;
}

/** The font files as `@font-face` rules with data addresses. */
export async function embeddedBrandFontCss(brand: SiteBrand): Promise<string | undefined> {
  try {
    const rules = await Promise.all(
      brandFiles(brand).map(
        async ({ family, weight, src }) =>
          `@font-face{font-family:"${family}";font-weight:${weight};src:url(${await dataUrl(src, "font/ttf")})}`,
      ),
    );
    return rules.join("");
  } catch {
    return undefined;
  }
}
