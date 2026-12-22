// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The operator's own images, typefaces and colours (`site.logo`, `site.textFont`, `site.accentColor` …), read and
 * checked once with the settings. Each image is also drawn as a PNG for the places that cannot show SVG: emails,
 * canvases and the flyer.
 */
import { Resvg } from "@resvg/resvg-js";
import { BRAND } from "@petitions/core/brand";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SiteConfig } from "@petitions/core";
import {
  BRAND_PICTURES,
  brandImagesOn,
  illustrationPlace,
  MIN_TEXT,
  type CardLook,
  type CardShape,
  type IllustrationPlace,
  type FlyerLook,
  type SiteBrand,
  type TextFont,
} from "@petitions/rendering";
import {
  cardTones,
  faintShare,
  groundsCss,
  namedColours,
  siteColours,
  STYLESHEET,
  type CardTone,
  type SiteColours,
} from "./brand-colours.ts";

/** The SVG as given, its PNG (256 pixels high, a card's illustration 512), and its width for a height of 1. */
export interface BrandImage {
  svg: Uint8Array;
  png: Uint8Array;
  aspect: number;
  /** Its pixels (RGBA) at a small size, for measuring how it stands out. */
  pixels: Uint8Array;
}
/** The TrueType file and where it is. */
interface BrandFont {
  ttf: Uint8Array;
  path: string;
}

export interface BrandFiles extends Partial<Record<ImageSetting, BrandImage>> {
  nameFont?: BrandFont & { family: string };
  /** The family both weights declare, and the titles' own weight and spacing where the site sets them. */
  textFont?: {
    family: string;
    regular: BrandFont;
    bold: BrandFont;
    heading: NonNullable<TextFont["heading"]>;
    /** The declarations of page headings; empty where the site sets neither. */
    headings: string;
  };
  /** The corners' radius in pixels and the logo's height for a name height of 1, where the site sets them. */
  cornerRadius?: number;
  logoScale?: number;
  /** The colours emails are written in, where they have no band. */
  plainEmail?: SiteColours["themes"];
  /** How each share card is drawn, where the site sets its cards: its colours, and the settings of its images. */
  cards?: Record<CardShape, CardFiles>;
  flyer?: FlyerLook;
  /** What cards and the flyer leave out, where the site sets `cardShows`. */
  hides?: NonNullable<SiteBrand["hides"]>;
  /** What the operator should look at: an image that does not stand out where it is shown. */
  warnings?: string[];
  /** Where the config's colours are not the stylesheet's. */
  colours?: SiteColours;
  /** The footer's ground and the home page's band, as rules. */
  grounds?: string;
}

/** The PNG's height: room for the largest place it is drawn (a printed flyer's 32 points at 300 dpi is 133). */
const PNG_HEIGHT = 256;
/** A card's illustration is drawn up to 480 pixels high, the received image's still 256 wide on screens of two pixels a point. */
const LARGE_PNG_HEIGHT = 512;
const SITE_CARD = { width: 1200, height: 630 };
/** The height an image's pixels are measured at. */
const PIXELS_HEIGHT = 48;
/** The title sizes of a card over a strip, under its own: three lines down to the smallest text. */
const STRIP_STEPS = [48, 40, MIN_TEXT].map((size) => [size, 3] as const);
/** The images with another for the dark theme and dark surfaces (`logoDark` …), each with the name its files are served under. */
const PAIRS = {
  logo: "logo",
  nameImage: "name",
  receivedImage: "received",
  footerImage: "footer",
  tipImage: "tip",
  skyImage: "sky",
  icon: "icon",
} as const;
type Paired = keyof typeof PAIRS;
/** Every name an image with a dark counterpart may be served under. */
export const PAIRED_FILES = Object.values(PAIRS).flatMap((name) =>
  [name, `${name}-dark` as const].flatMap((one) => [`${one}.svg` as const, `${one}.png` as const]),
);
/** Every image setting with that name. */
const IMAGES = {
  ...(Object.fromEntries(
    Object.entries(PAIRS).flatMap(([one, name]) => [
      [one, name],
      [`${one}Dark`, `${name}-dark`],
    ]),
  ) as Record<Paired | `${Paired}Dark`, string>),
  cardImage: "card",
  squareCardImage: "square-card",
  siteCard: "site-card",
};
type ImageSetting = keyof typeof IMAGES;
const IMAGE_SETTINGS = Object.keys(IMAGES) as ImageSetting[];
const CARD_IMAGES = ["cardImage", "squareCardImage"] as const;
/** The images pages show, as SVG, and those drawings take, as PNG: a received image's is its still. */
const SHOWN = IMAGE_SETTINGS.filter((one) => one.replace("Dark", "") in PAIRS);
const STILL = ["receivedImage", "receivedImageDark"] as const;
const DRAWN = [...BRAND_PICTURES, ...CARD_IMAGES, ...STILL, "siteCard"] as const;
const LARGE: readonly ImageSetting[] = [...CARD_IMAGES, ...STILL];
const CARD_SETTINGS = ["cardTones", "cardTone", "footerImage", ...CARD_IMAGES] as const;
type OtherSetting =
  | `${"accent" | "page" | "panel" | "text" | "footer" | "band"}Color`
  | "nameFont"
  | "textFont"
  | "cardShows"
  | "cornerRadius"
  | "emailHeader"
  | "logoScale";
/** Whether an image is solid at a point (0 to 1 across and down it), by its small pixels. */
const solidity = ({ pixels }: BrandImage) => {
  const width = pixels.length / 4 / PIXELS_HEIGHT;
  return (across: number, down: number) =>
    pixels[4 * (Math.floor(down * PIXELS_HEIGHT) * width + Math.floor(across * width)) + 3]! > 127;
};
interface CardFiles extends CardTone {
  place?: IllustrationPlace | undefined;
  steps?: CardLook["steps"];
  band: string | undefined;
  image: ImageSetting | undefined;
  foot?: ImageSetting | undefined;
}

/** A file `site.<setting>` names, from `directory` (config/); throws, naming the setting, where it cannot be read. */
export function readConfigFile(setting: string, directory: string, path: string): Buffer {
  try {
    return readFileSync(resolve(directory, path));
  } catch (error) {
    throw new Error(`site.${setting}: cannot read ${path} (${(error as NodeJS.ErrnoException).code ?? error})`, {
      cause: error,
    });
  }
}

/** The files `site` names, from `directory` (config/), and its colours; throws, naming the setting, for one unusable. */
export function readBrandFiles(
  given: Pick<SiteConfig["site"], ImageSetting | OtherSetting | "cardTones" | "cardTone" | "palette">,
  directory: string,
): BrandFiles {
  const site = namedColours(given);
  const read = (setting: string, path: string) => readConfigFile(setting, directory, path);
  const image = (setting: ImageSetting, path: string): BrandImage => {
    const svg = read(setting, path);
    const height = setting === "siteCard" ? SITE_CARD.height : LARGE.includes(setting) ? LARGE_PNG_HEIGHT : PNG_HEIGHT;
    let drawn: Resvg;
    try {
      drawn = new Resvg(svg, { fitTo: { mode: "height", value: height } });
    } catch (error) {
      throw new Error(`site.${setting}: ${path} is not an SVG image`, { cause: error });
    }
    if (setting === "siteCard" && drawn.width / drawn.height !== SITE_CARD.width / SITE_CARD.height)
      throw new Error(`site.siteCard: ${path} must be ${SITE_CARD.width} by ${SITE_CARD.height}`);
    const pixels = new Resvg(svg, { fitTo: { mode: "height", value: PIXELS_HEIGHT } }).render().pixels;
    return { svg, png: drawn.render().asPng(), aspect: drawn.width / drawn.height, pixels };
  };
  const font = (setting: string, path: string) => {
    const ttf = read(setting, path);
    const family = trueTypeFamily(ttf);
    if (!family) throw new Error(`site.${setting}: ${path} is not a TrueType font (.ttf with glyph outlines)`);
    // The name goes into stylesheets and SVG attributes as it is.
    if (!/^[\p{L}\p{N} ._-]+$/u.test(family))
      throw new Error(
        `site.${setting}: the font's family name "${family}" may hold only letters, digits, spaces, . _ -`,
      );
    return { ttf, path: resolve(directory, path), family };
  };
  const files: BrandFiles = {};
  for (const setting of IMAGE_SETTINGS) if (site[setting]) files[setting] = image(setting, site[setting]);
  for (const one of Object.keys(PAIRS) as Paired[])
    if (files[`${one}Dark`] && !files[one])
      throw new Error(`site.${one}Dark: needs site.${one}, the image it stands in for in the dark theme`);
  if (site.nameFont) files.nameFont = font("nameFont", site.nameFont);
  if (site.textFont) {
    const regular = font("textFont.regular", site.textFont.regular);
    const bold = font("textFont.bold", site.textFont.bold);
    if (regular.family !== bold.family)
      throw new Error(`site.textFont: the two files are of different families ("${regular.family}", "${bold.family}")`);
    const { headingWeight: weight, headingTracking: tracking } = site.textFont;
    files.textFont = {
      family: regular.family,
      regular,
      bold,
      heading: { weight: weight ?? 700, tracking: tracking ?? 0 },
      // Pages keep the stylesheet's own heading type for the part the site does not set.
      headings: `${weight ? `font-weight: ${weight}; ` : ""}${tracking === undefined ? "" : `letter-spacing: ${tracking}em; `}`,
    };
  }
  if (site.cornerRadius !== undefined) files.cornerRadius = site.cornerRadius;
  if (site.logoScale !== undefined) files.logoScale = site.logoScale;
  /** The setting an image was read for. */
  const settingOf = (image: BrandImage | undefined) => IMAGE_SETTINGS.find((one) => image && files[one] === image);
  const colours = siteColours(site);
  if (colours) files.colours = colours;
  const themes = colours?.themes ?? STYLESHEET;
  if (site.emailHeader === "plain") files.plainEmail = themes;
  const grounds = groundsCss(site, themes.light);
  if (grounds) files.grounds = grounds;
  const { accent, strip } = (colours?.drawn ?? BRAND).light;
  const { wide, square, flyer } = cardTones(site, themes.light);
  const wideImage = files.cardImage && ("cardImage" as const);
  const squareImage = files.squareCardImage ? ("squareCardImage" as const) : wideImage;
  const { cardShows: shows } = site;
  if (shows)
    files.hides = { count: shows.count === false, deadline: shows.deadline === false, author: shows.author === false };
  if (CARD_SETTINGS.some((one) => site[one])) {
    // A card on the accent has the deeper band behind its call to action. Under a strip, the call to action's row
    // is a band in the accent, written in the colour of a button's text, and the title steps further down.
    const measured = (one?: ImageSetting) => one && files[one] && { ...files[one], solid: solidity(files[one]) };
    const card = (shape: CardShape, tone: CardTone, image?: ImageSetting, foot?: ImageSetting): CardFiles => ({
      ...tone,
      ...(foot && { highlight: themes.light["button-text"]!, steps: STRIP_STEPS }),
      image,
      place: measured(image) && illustrationPlace(shape, measured(image)!, measured(foot)),
      foot,
      band: foot ? accent : tone.background !== accent ? undefined : strip,
    });
    files.cards = {
      wide: card("wide", wide, wideImage, settingOf(brandImagesOn(files, wide.dark).footerImage)),
      square: card("square", square, squareImage),
    };
    // A flyer whose tone the site names is on paper of that tone.
    files.flyer = { ...flyer, paper: site.cardTone?.flyer !== undefined };
  }
  // Each image is measured on every ground it is shown on: most of it has to stand out there.
  const warnings: string[] = [];
  const cue = (shown: BrandImage | undefined, where: string, ground: string, dark = false) => {
    const setting = settingOf(shown);
    if (!setting || faintShare(shown!.pixels, ground) <= 0.5) return;
    const other = `${setting}Dark`;
    warnings.push(
      `site.${setting}: low contrast on ${where} (${ground}); ${dark && other in IMAGES ? `add site.${other} or ` : ""}adjust the image`,
    );
  };
  for (const [dark, where, ground, marked] of [
    [false, "the light theme header", themes.light["tone"]!, true],
    [true, "the dark theme header", themes.dark["tone"]!, true],
    ...(files.plainEmail ? [] : [[true, "the email header", accent, true] as const]),
    [flyer.dark, "the flyer's bands", flyer.background, true],
    [wide.dark, "the wide card", wide.background, !wideImage],
    [square.dark, "the square card", square.background, !squareImage],
  ] as const) {
    const shown = brandImagesOn(files, dark);
    if (marked) cue(shown.logo, where, ground, dark);
    cue(shown.nameImage, where, ground, dark);
  }
  for (const one of ["tipImage", "receivedImage"] as const) {
    cue(files[one], "the light theme page", themes.light["page"]!);
    cue(files[`${one}Dark`] ?? files[one], "the dark theme page", themes.dark["page"]!, true);
  }
  cue(wideImage && files[wideImage], "the wide card", wide.background);
  cue(squareImage && files[squareImage], "the square card", square.background);
  if (warnings.length) files.warnings = warnings;
  return files;
}

/** The files a browser fetches, by the name each is served under. */
export const servedBrandFiles = (files: BrandFiles): Readonly<Record<string, Uint8Array>> => ({
  ...Object.fromEntries(SHOWN.flatMap((one) => (files[one] ? [[`${IMAGES[one]}.svg`, files[one].svg]] : []))),
  ...Object.fromEntries(DRAWN.flatMap((one) => (files[one] ? [[`${IMAGES[one]}.png`, files[one].png]] : []))),
  ...(files.nameFont && { "name-font.ttf": files.nameFont.ttf }),
  ...(files.textFont && { "text-font.ttf": files.textFont.regular.ttf, "text-font-bold.ttf": files.textFont.bold.ttf }),
});

/** A page's image: its SVG's address and proportions, and its still PNG's where it may move. */
export interface PagePicture {
  src: string;
  aspect: number;
  still?: string;
}
/** An image and the one the dark theme shows in its place. */
export type PagePictures = readonly [light: PagePicture | undefined, dark: PagePicture | undefined];
/** The images pages show, each with its dark one, at the address `at` gives its served name. */
export const pagePictures = (files: BrandFiles, at: (name: string) => string) =>
  Object.fromEntries(
    (Object.keys(PAIRS) as Paired[]).map((one) => [
      one,
      ([one, `${one}Dark`] as const).map((setting) => {
        const [image, name] = [files[setting], IMAGES[setting]];
        const moves = (STILL as readonly string[]).includes(setting);
        return image && { src: at(`${name}.svg`), aspect: image.aspect, ...(moves && { still: at(`${name}.png`) }) };
      }),
    ]),
  ) as unknown as Record<Paired, PagePictures>;

/** The brand as drawings take it (page scripts, share cards): each file at the address `at` gives its served name. */
export function drawnBrand(files: BrandFiles, at: (name: string) => string): SiteBrand {
  const { nameFont, textFont, colours, cards, flyer, hides } = files;
  const picture = (one: ImageSetting | undefined) =>
    one && files[one] ? { src: at(`${IMAGES[one]}.png`), aspect: files[one].aspect } : undefined;
  const card = ({ image, place, foot, ...look }: CardFiles) => ({
    ...look,
    image: place && { ...picture(image)!, ...place },
    foot: picture(foot),
  });
  return {
    ...Object.fromEntries(BRAND_PICTURES.flatMap((one) => (files[one] ? [[one, picture(one)]] : []))),
    ...(nameFont && { nameFont: { src: at("name-font.ttf"), family: nameFont.family } }),
    ...(textFont && {
      textFont: {
        family: textFont.family,
        regular: at("text-font.ttf"),
        bold: at("text-font-bold.ttf"),
        heading: textFont.heading,
        title: `font-weight:${textFont.heading.weight};letter-spacing:${textFont.heading.tracking}em`,
      },
    }),
    ...(colours && { colours: colours.drawn }),
    ...(cards && { cards: { wide: card(cards.wide), square: card(cards.square) } }),
    ...(flyer && { flyer }),
    ...(hides && { hides }),
  };
}

/**
 * The family a TrueType file declares (its typographic family, else its family), when it is one with the tables
 * every place it is drawn reads: `glyf` outlines (the flyer's embedder reads no others), `cmap` and `name`.
 */
function trueTypeFamily(bytes: Uint8Array): string | undefined {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (![0x00010000, 0x74727565].includes(view.getUint32(0))) return undefined;
    const tables = new Map<string, number>();
    for (let at = 12, left = view.getUint16(4); left > 0; at += 16, left--)
      tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), view.getUint32(at + 8));
    const name = tables.get("name");
    if (name === undefined || !tables.has("glyf") || !tables.has("cmap")) return undefined;
    const strings = name + view.getUint16(name + 4);
    const records = Array.from({ length: view.getUint16(name + 2) }, (_, index) => {
      const at = name + 6 + 12 * index;
      const [platform, , , id, length, offset] = [0, 2, 4, 6, 8, 10].map((field) => view.getUint16(at + field));
      return { platform, id, length: length!, offset: offset! };
    });
    // Unicode and Windows names are UTF-16 big-endian.
    const record = [16, 1]
      .map((id) => records.find((one) => one.id === id && (one.platform === 0 || one.platform === 3)))
      .find(Boolean);
    if (!record) return undefined;
    const start = strings + record.offset;
    return new TextDecoder("utf-16be").decode(bytes.subarray(start, start + record.length)).trim() || undefined;
  } catch {
    return undefined;
  }
}
