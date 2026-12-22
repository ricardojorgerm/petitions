// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { withoutEmoji, wrapWords } from "./text-wrap.ts";
/**
 * The petition's share cards, as one SVG layout: the server renders it to the PNGs link previews show, and the browser
 * draws the same markup after signing. The wide card (1200×630) and the square card (1200×1200, for places that crop)
 * carry the same lines inside their margins; long titles step down in size, then end at a clause or a word.
 */
import { BRAND, MARK_STROKE, SIGNING_MARK, type BrandColours } from "@petitions/core/brand";
import { html, raw, type HtmlValue, type SafeHtml } from "./safe-html.ts";
import { trimWeakEnding } from "./title-fit.ts";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
/** The minimum size for the main card text; long footer addresses shrink to fit. */
export const MIN_TEXT = 36;
export interface SocialCardInput {
  title: string;
  /** The petition's summary (for the flyer; the card does not print it). */
  summary?: string;
  siteName: string;
  /** The site's own host name (from its configured origin). */
  host: string;
  /** The petition's path, e.g. "/mais-arvores", shown after the host so the address can be typed. */
  path?: string;
  received?: number;
  goal?: number;
  /** Signing has ended (closed, delivered or archived). */
  closed?: boolean;
  /** Shown only when the author is public. */
  author?: { name: string; verified: boolean };
  text: {
    /**
     * The pill above the title: how many signatures are left, or that the petition is closed (the urgency wins over
     * it).
     */
    tag?: string;
    /** "19/25" with a goal, else the number of signatures; once closed, the whole result line. */
    hero?: string;
    /** The word beside the number: signatures, or that the goal is reached. */
    heroLabel?: string;
    by: string;
    /** The call to action: sign now, or see the result once closed. */
    cta: string;
    /** When the petition closes, when that is near. */
    urgency: string;
    /** Signatures against the goal, for the flyer. */
    count?: string;
    /** The closing date, for the flyer. */
    deadline?: string;
    remaining?: string;
    goal?: string;
  };
}

/** The operator's own images, typefaces and colours (config `site.logo`, `site.nameFont` …); without, the built-in ones. */
export interface SiteBrand {
  /** A PNG of the logo, where the drawing can reach it, and its width for a height of 1; and the one for dark surfaces. */
  logo?: BrandPicture;
  logoDark?: BrandPicture;
  /** A PNG of the site's name, drawn as tall as the mark in place of the typed name; and the one for dark surfaces. */
  nameImage?: BrandPicture;
  nameImageDark?: BrandPicture;
  /** A PNG of the strip drawn across the foot of the flyer; and the one for dark surfaces. */
  footerImage?: BrandPicture;
  footerImageDark?: BrandPicture;
  /** The name's TrueType file and the family it declares. */
  nameFont?: { src: string; family: string };
  /** The text's TrueType files, weights 400 and 700, and the family they declare. */
  textFont?: TextFont;
  /** The colours drawn outside the stylesheet, where the site sets its own. */
  colours?: BrandColours;
  /** How each share card is drawn, where the site sets its cards. */
  cards?: Record<CardShape, CardLook>;
  /** The flyer's tone, where the site sets its cards. */
  flyer?: FlyerLook;
  /** What cards and the flyer leave out: the count and its bar, the closing date, the author. */
  hides?: { count: boolean; deadline: boolean; author: boolean };
}
/** The images of a brand that drawings take as PNGs: each has another for dark surfaces (`logoDark` …). */
const PAIRED = ["logo", "nameImage", "footerImage"] as const;
type Paired = (typeof PAIRED)[number];
export const BRAND_PICTURES = /* @__PURE__ */ PAIRED.flatMap((one) => [one, `${one}Dark`] as const);
export interface BrandPicture {
  src: string;
  aspect: number;
}
export interface TextFont {
  family: string;
  regular: string;
  bold: string;
  /** The style of a title drawn as SVG: its weight and letter spacing. */
  title: string;
  /** The same two as numbers (the spacing in em), where the site sets them: unset, bold and unspaced. */
  heading?: { weight: number; tracking: number };
}
/** A tone of cards and the flyer: a background, the text colour that reads on it and the call to action's. */
export interface CardTone {
  background: string;
  ink: string;
  /** The dark tone: it takes the name's image for dark surfaces. */
  dark: boolean;
  highlight: string;
}
/** The tone of a brand that sets none: white on the accent. */
export const builtInTone = (brand: SiteBrand): CardTone => ({
  background: (brand.colours ?? BRAND).light.accent,
  ink: INK,
  dark: true,
  highlight: INK,
});
/** One card's tone and what the card shows. */
export interface CardLook extends CardTone {
  /** The band behind the call to action. */
  band?: string | undefined;
  /** The strip above the call to action's row, which then lies along the foot on the band. */
  foot?: BrandPicture | undefined;
  /** The illustration, in the logo's place, where `illustrationPlace` stood it. */
  image?: (BrandPicture & IllustrationPlace) | undefined;
  /** Title sizes below the card's own, which a title steps down to before it is cut. */
  steps?: Geometry["steps"] | undefined;
}
/** An illustration's corner and height, and whether it stands beside the text (else above the title). */
export interface IllustrationPlace {
  x: number;
  y: number;
  height: number;
  beside: boolean;
}
/** The flyer's tone; `paper` where it covers the whole page, else it colours the bands. */
export interface FlyerLook extends CardTone {
  paper: boolean;
}

/** Each of those images on a surface: the one for dark surfaces on a dark one, where the site has it. */
export const brandImagesOn = <Image>(
  brand: { [Key in (typeof BRAND_PICTURES)[number]]?: Image | undefined },
  dark: boolean,
) =>
  Object.fromEntries(PAIRED.map((one) => [one, (dark && brand[`${one}Dark`]) || brand[one]])) as {
    [Key in Paired]: Image | undefined;
  };

/** The site name's typeface: the operator's, else the bundled Libre Caslon Text Bold, as on the site. */
export const nameFontFamily = (brand: SiteBrand): string =>
  `${brand.nameFont ? `'${brand.nameFont.family}'` : "Libre Caslon Text"}, Georgia, serif`;

/** The text's typeface: the operator's, else the bundled Public Sans. */
export const textFont = (brand: SiteBrand): TextFont =>
  brand.textFont ?? {
    family: "Public Sans",
    regular: "/static/fonts/PublicSans-Regular.ttf",
    bold: "/static/fonts/PublicSans-Bold.ttf",
    title: "font-weight:700",
  };
export const textFontFamily = (brand: SiteBrand): string => `'${textFont(brand).family}', system-ui, sans-serif`;

/** A text's length in characters, which a layout sizes it by. */
const letters = (text: string) => Array.from(text).length;

/** Splits text into at most `max` lines of about `limit` characters, balanced so no word is left alone. */
export function balancedLines(value: string, limit: number, max: number): { lines: string[]; fits: boolean } {
  const greedy = (width: number) => wrapWords(value, (text) => letters(text) <= width);
  const first = greedy(limit);
  if (first.length > max) {
    const kept = first.slice(0, max);
    // Prefer ending at a clause (a comma, colon or dash in the second half of the last line).
    const clause = Math.max(...[",", ";", ":", " –", " —"].map((mark) => kept[max - 1]!.lastIndexOf(mark)));
    if (clause > kept[max - 1]!.length / 2) {
      // Cut at a clause, marked with "…" (the same as the alt text and the share message).
      kept[max - 1] = `${kept[max - 1]!.slice(0, clause).trimEnd()}…`;
      return { lines: kept, fits: false };
    }
    // Else cut at a word, never on a short linking word ("já…", "de…"), and drop a dangling comma.
    kept[max - 1] = `${Array.from(trimWeakEnding(kept[max - 1]!))
      .slice(0, limit - 1)
      .join("")}…`;
    return { lines: kept, fits: false };
  }
  // Narrow the measure while the line count stays the same: lines even out and orphans disappear.
  let best = first;
  for (let width = limit - 1; width >= Math.ceil(limit / 2); width--) {
    const attempt = greedy(width);
    if (attempt.length !== first.length) break;
    best = attempt;
  }
  return { lines: best, fits: true };
}

const INK = "#ffffff";
const BOLD = raw('font-weight="700"');
const URGENT = "#ffe08a";
const DARK_INK = "#1b2227";
/** About 0.56em a character in the wordmark's typeface (measured 0.54 for "Petições"). */
const NAME_EM = 0.56;
const coordinate = (value: number) => Math.round(value * 10) / 10;
/** Titles are set in the bold weight, so they wrap at about 0.54em a character (measured 0.50). */
const TITLE_EM = 0.54;

/** Advance widths for ASCII 32–126 from the bundled PublicSans-Regular.ttf (1000 units/em).
 * URLs use these metrics so wide letters cannot escape their footer column. */
const ADDRESS_ADVANCES = [
  243, 251, 426, 603, 658, 904, 708, 248, 302, 309, 394, 554, 242, 378, 225, 350, 612, 407, 596, 630, 628, 640, 622,
  600, 648, 624, 226, 240, 546, 554, 546, 521, 831, 710, 670, 688, 694, 620, 594, 733, 766, 283, 388, 682, 578, 886,
  754, 734, 636, 748, 676, 670, 594, 700, 672, 954, 688, 607, 637, 303, 350, 303, 473, 518, 218, 553, 596, 544, 596,
  566, 396, 622, 576, 248, 262, 562, 303, 865, 577, 566, 596, 596, 391, 506, 389, 580, 504, 780, 564, 535, 480, 328,
  263, 332, 568,
];
const addressWidth = (text: string, size: number) =>
  (Array.from(text).reduce((sum, character) => sum + (ADDRESS_ADVANCES[character.charCodeAt(0) - 32] ?? 1000), 0) *
    size) /
  1000;

export type CardShape = "wide" | "square";
interface Geometry {
  width: number;
  height: number;
  left: number;
  column: number;
  /** Text sizes: the smallest, the secondary lines, the big figure. */
  min: number;
  secondary: number;
  figure: number;
  titleTop: number;
  countBaseline: number;
  barTop: number;
  barHeight: number;
  stripTop: number;
  /** Title sizes, largest first, with the line count each may use. */
  steps: readonly (readonly [number, number])[];
  /** How far the call to action's rows rise where no band is behind them, to leave a margin under them. */
  lift: number;
}
const GEOMETRY: Record<CardShape, Geometry> = {
  wide: {
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    left: 64,
    column: CARD_WIDTH - 128,
    min: MIN_TEXT,
    secondary: 44,
    figure: 96,
    titleTop: 112,
    countBaseline: 440,
    barTop: 462,
    barHeight: 22,
    stripTop: 520,
    steps: [
      [80, 2],
      [72, 2],
      [64, 3],
      [56, 3],
    ],
    lift: 0,
  },
  square: {
    width: 1200,
    height: 1200,
    left: 88,
    column: 1200 - 176,
    min: 44,
    secondary: 52,
    figure: 132,
    titleTop: 236,
    countBaseline: 896,
    barTop: 926,
    barHeight: 28,
    stripTop: 1010,
    steps: [
      [130, 2],
      [116, 3],
      [104, 4],
      [92, 4],
      [80, 5],
      [72, 5],
    ],
    lift: 60,
  },
};

/** A card's foot: the band's height, where the call to action's rows start, and where the strip above them does. */
function footOf(geometry: Geometry, look: { foot?: { aspect: number } | undefined; band?: string | undefined }) {
  // The strip lies as wide as the card on the call to action's row, a band along the foot that continues it.
  const band = look.foot ? Math.round(geometry.secondary * 1.7) : geometry.height - geometry.stripTop;
  const rowsTop = geometry.height - band - (look.foot || look.band ? 0 : geometry.lift);
  // Every word and bar above the row is drawn above the strip too.
  return { band, rowsTop, stripTop: look.foot ? rowsTop - geometry.width / look.foot.aspect : rowsTop };
}

/** Whether an image is solid at a point, both from 0 to 1 across and down it. */
type Solid = (across: number, down: number) => boolean;
/**
 * Where a card's illustration stands: in the square card's top corner, a third of its width; beside the wide card's
 * text, centred above the foot. Over a strip it starts nearer the top and is as tall, up to a third of the card's
 * width, as keeps its drawing a margin clear of the strip's.
 */
export function illustrationPlace(
  shape: CardShape,
  { aspect, solid }: { aspect: number; solid: Solid },
  foot?: { aspect: number; solid: Solid },
): IllustrationPlace {
  const geometry = GEOMETRY[shape];
  const margin = Math.round(geometry.min * 0.9);
  const { stripTop } = footOf(geometry, { foot });
  const beside = shape === "wide";
  const place = (height: number, y: number) => ({
    x: (beside ? geometry.width - margin : geometry.left + geometry.column) - height * aspect,
    y,
    height,
    beside,
  });
  const third = geometry.width / 3 / aspect;
  if (!beside) return place(third, margin);
  if (!foot) {
    const height = Math.min(geometry.width * 0.4, (stripTop - 2 * margin) * aspect) / aspect;
    return place(height, (stripTop - height) / 2);
  }
  const SAMPLES = 48;
  const clear = ({ x, y, height }: IllustrationPlace) => {
    for (let at = 0; at < SAMPLES * SAMPLES; at++) {
      const [across, down] = [((at % SAMPLES) + 0.5) / SAMPLES, (Math.floor(at / SAMPLES) + 0.5) / SAMPLES];
      const under = ((y + down * height + margin - stripTop) * foot.aspect) / geometry.width;
      if (
        under >= 0 &&
        under < 1 &&
        solid(across, down) &&
        foot.solid((x + across * height * aspect) / geometry.width, under)
      )
        return false;
    }
    return true;
  };
  for (let height = third; ; height -= 8) {
    const placed = place(height, margin / 2);
    if (height < third / 2 || clear(placed)) return placed;
  }
}

export function socialCardSvg(input: SocialCardInput, shape: CardShape = "wide", brand: SiteBrand = {}): string {
  const geometry = GEOMETRY[shape];
  const look = brand.cards?.[shape] ?? {
    ...builtInTone(brand),
    band: (brand.colours ?? BRAND).light.strip,
  };
  const hides: Partial<NonNullable<SiteBrand["hides"]>> = brand.hides ?? {};
  const { background, ink } = look;
  const leftEdge = geometry.left;
  const fullRight = leftEdge + geometry.column;
  const title = withoutEmoji(input.title);
  const received = input.received ?? 0;
  const known = input.received !== undefined;
  const goal = input.goal;
  const parts: SafeHtml[] = [];
  const mark = Math.round(geometry.min * 1.34);
  const top = Math.round(geometry.min * 0.9);
  /** A line of words from `x` on the baseline `y`; and one from the left edge. */
  const line = (x: number, y: number, size: number, content: HtmlValue, attributes: HtmlValue = "") =>
    html`<text x="${coordinate(x)}" y="${coordinate(y)}" font-size="${size}" ${attributes}>${content}</text>`;
  const words = (y: number, size: number, content: HtmlValue, attributes?: HtmlValue) =>
    line(leftEdge, y, size, content, attributes);
  /** A rectangle, its corners rounded by `rx`. */
  const rect = (
    x: number,
    y: number,
    width: number,
    height: number,
    fill: string,
    rx = 0,
    attributes: HtmlValue = "",
  ) =>
    html`<rect
      x="${coordinate(x)}"
      y="${coordinate(y)}"
      width="${coordinate(width)}"
      height="${coordinate(height)}"
      rx="${coordinate(rx)}"
      fill="${fill}"
      ${attributes}
    />`;
  /** One of the operator's images, `height` tall: in the brand row as tall as the mark. */
  const picture = ({ src, aspect }: BrandPicture, x: number, y = top, height = mark) =>
    html`<image
      href="${src}"
      x="${coordinate(x)}"
      y="${coordinate(y)}"
      width="${coordinate(height * aspect)}"
      height="${coordinate(height)}"
    />`;
  const { band, rowsTop, stripTop } = footOf(geometry, look);
  // The illustration stands beside the text, or in the top corner with the title under it.
  let [columnRight, rightEdge, titleTop] = [fullRight, fullRight, geometry.titleTop];
  if (look.image) {
    const { x, y, height, beside } = look.image;
    parts.push(picture(look.image, x, y, height));
    rightEdge = x - 24;
    if (beside) columnRight = rightEdge;
    else titleTop = Math.max(titleTop, y + height + top);
  }
  const columnWidth = columnRight - leftEdge;
  // Keep short addresses beside the action; long addresses get the footer's full second row.
  // No minimum font clamp: the whole address must fit, including the maximum permitted slug.
  const address = `${input.host}${input.path ?? ""}`;
  const beside = geometry.column - addressWidth(input.text.cta, geometry.secondary) * 1.04 - 48;
  // Under a strip the row is one line, whatever the address's length.
  const oneLine = !!look.foot || (shape === "wide" && addressWidth(address, geometry.min) * 1.04 <= beside);
  const addressRoom = oneLine ? beside : geometry.column;
  const addressSize = Math.min(geometry.min, Math.floor(addressRoom / Math.max(1, addressWidth(address, 1) * 1.04)));
  // Above a strip the count goes without its bar, which leaves the title two lines.
  const barTop = stripTop - (geometry.stripTop - geometry.barTop);
  const countBaseline = look.foot ? stripTop - geometry.min : barTop - (geometry.barTop - geometry.countBaseline);
  // Row 1: the wordmark at the left edge, the pill at the right edge, sized to its text.
  const { logo, nameImage: name } = brandImagesOn(brand, look.dark);
  const markWidth = look.image ? 0 : mark * (logo?.aspect ?? 1) + 14;
  const nameLeft = leftEdge + markWidth;
  // The name's image alone, the illustration in the logo's place, stands a margin from the top, a little taller,
  // and the title well under it.
  const [nameTop, nameHeight, under] = name && look.image ? [leftEdge, leftEdge * 1.14, 2.5 * top] : [top, mark, top];
  const nameWidth = markWidth + (name ? nameHeight * name.aspect : letters(input.siteName) * geometry.min * NAME_EM);
  titleTop = Math.max(titleTop, nameTop + nameHeight + under);
  parts.push(
    html`<g>
      ${
        look.image
          ? ""
          : logo
            ? picture(logo, leftEdge)
            : html`${rect(leftEdge, top, mark, mark, ink, (mark * 7) / 32)}
                <path
                  transform="translate(${leftEdge} ${top}) scale(${coordinate(mark / 32)})"
                  d="${SIGNING_MARK}"
                  fill="none"
                  stroke="${background}"
                  stroke-width="${MARK_STROKE}"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />`
      }
      ${
        name
          ? picture(name, nameLeft, nameTop, nameHeight)
          : line(
              nameLeft,
              top + mark * 0.78,
              geometry.min,
              input.siteName,
              html`font-family="${nameFontFamily(brand)}" ${BOLD}`,
            )
      }
    </g>`,
  );
  const pillText = hides.deadline ? "" : input.text.urgency || input.text.tag || "";
  // Sized to its text (bold runs about 0.55em a character) with 28px either side, 24px clear of the wordmark;
  // left out where a long site name leaves no room for it whole.
  const pillWidth = letters(pillText) * geometry.min * 0.55 + 56;
  if (pillText && pillWidth <= rightEdge - leftEdge - nameWidth - 24) {
    const urgent = !!input.text.urgency;
    const pillHeight = Math.round(geometry.min * 1.56);
    const pillTop = top + mark / 2 - pillHeight / 2;
    parts.push(
      html`<g data-pill="">
        ${rect(rightEdge - pillWidth, pillTop, pillWidth, pillHeight, urgent ? URGENT : ink, pillHeight / 2)}
        ${line(
          rightEdge - pillWidth / 2,
          pillTop + pillHeight * 0.7,
          geometry.min,
          pillText,
          html`text-anchor="middle" fill="${urgent ? DARK_INK : background}" ${BOLD}`,
        )}
      </g>`,
    );
  }
  // The count row and its bar, at the same height on every card.
  const rowTop = hides.count ? stripTop : countBaseline - geometry.figure * 0.75;
  if (!hides.count && known && input.text.hero) {
    // The label beside the figure shrinks to fit the column ("assinaturas · faltam 6").
    const figureWidth = letters(input.text.hero) * geometry.figure * 0.58;
    const labelRoom = columnWidth - figureWidth - 20;
    const label = input.text.heroLabel ?? "";
    const labelSize = Math.max(
      geometry.min * 0.9,
      Math.min(geometry.secondary, Math.floor(labelRoom / Math.max(1, letters(label) * 0.55))),
    );
    parts.push(
      words(
        countBaseline,
        geometry.figure,
        html`${input.text.hero}${label ? html`<tspan font-size="${labelSize}" dx="20">${label}</tspan>` : ""}`,
        BOLD,
      ),
    );
    if (goal && !look.foot) {
      const share = Math.min(1, received / goal);
      // The bar's track, and the part of it that is full.
      const bar = (width: number, opacity: number) =>
        rect(leftEdge, barTop, width, geometry.barHeight, ink, geometry.barHeight / 2, html`fill-opacity="${opacity}"`);
      parts.push(bar(columnWidth, 0.28));
      if (share > 0) parts.push(bar(Math.max(geometry.barHeight, columnWidth * share), 1));
    }
  }
  // The author, whole or not at all: "Por Nome", then the name alone. Whether the site has checked the author is
  // shown on the petition page only, never on a card, flyer or badge; 32px clear of the figure.
  let titleBottom = rowTop - (look.foot ? top : 40);
  if (input.author && !hides.author) {
    const candidates = [`${input.text.by} ${input.author.name}`, input.author.name];
    // Plain text measures about 0.48em a character in the bundled font.
    const line = candidates.find((text) => letters(text) * geometry.min * 0.48 <= columnWidth);
    const size = line ? Math.min(geometry.secondary, Math.floor(columnWidth / (letters(line) * 0.48))) : 0;
    const above = rowTop - 32 - size - 32;
    // Left out, too, where it would leave the title less than two lines.
    if (line && above - titleTop >= geometry.steps.at(-1)![0] * 1.86) {
      parts.push(words(rowTop - 32, size, line));
      titleBottom = above;
    }
  }
  // The title: the largest size whose lines fit between row 2 and the author; past that, cut at a clause.
  const room = titleBottom - titleTop;
  const steps = [...geometry.steps, ...(look.steps ?? [])];
  const smallest = steps.at(-1)!;
  // Letters set closer run narrower.
  const em = TITLE_EM + (brand.textFont?.heading?.tracking ?? 0);
  let size: number = smallest[0];
  const roomLines = Math.max(1, Math.floor((room - size * 0.78) / (size * 1.08)) + 1);
  let fitted = balancedLines(title, Math.floor(columnWidth / (size * em)), Math.min(smallest[1], roomLines));
  for (const [step, max] of steps) {
    const attempt = balancedLines(title, Math.floor(columnWidth / (step * em)), max);
    if (attempt.fits && step * 0.78 + (attempt.lines.length - 1) * step * 1.08 <= room) {
      size = step;
      fitted = attempt;
      break;
    }
  }
  const lead = size * 1.08;
  const block = size * 0.78 + (fitted.lines.length - 1) * lead;
  // The title sits in the middle of its room, so spare space never gathers in one gap.
  const first = titleTop + size * 0.78 + Math.max(0, room - block) / 2;
  fitted.lines.forEach((line, index) =>
    parts.push(words(first + index * lead, size, line, html`style="${textFont(brand).title}"`)),
  );
  const ctaSize = !oneLine && shape === "wide" ? geometry.min : geometry.secondary;
  const ctaBaseline = oneLine ? rowsTop + band / 2 + ctaSize * 0.36 : rowsTop + band * 0.4;
  const addressBaseline = oneLine ? ctaBaseline : rowsTop + band * 0.84;
  return html`<svg
    xmlns="http://www.w3.org/2000/svg"
    width="${geometry.width}"
    height="${geometry.height}"
    viewBox="0 0 ${geometry.width} ${geometry.height}"
  >
    ${rect(0, 0, geometry.width, geometry.height, background)}
    ${look.foot ? picture(look.foot, -3, stripTop, rowsTop - stripTop + 1) : ""}
    ${look.band ? rect(0, rowsTop, geometry.width, band, look.band) : ""}
    <g font-family="${textFontFamily(brand)}" fill="${ink}">
      ${parts} ${words(ctaBaseline, ctaSize, input.text.cta, html`fill="${look.highlight}" ${BOLD} data-card-cta=""`)}
      ${line(
        oneLine ? fullRight : leftEdge,
        addressBaseline,
        addressSize,
        address,
        html`text-anchor="${oneLine ? "end" : "start"}" fill="${look.foot ? look.highlight : ink}" data-card-address=""`,
      )}
    </g>
  </svg>`.value;
}
