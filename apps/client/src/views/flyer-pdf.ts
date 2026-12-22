// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The printable A5 flyer as vector PDF: real, selectable text and the QR code as one outline. Text is set in the
 * site's own typefaces, embedded as subsets; the PDF standard fonts only encode Western European letters, so when the
 * font files cannot be had they stand in and letters they lack are written without their accents.
 */
import {
  PDFDocument,
  StandardFonts,
  rgb,
  setCharacterSpacing,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";
import { BRAND, MARK_STROKE, SIGNING_MARK } from "@petitions/core/brand";
import {
  BRAND_PICTURES,
  builtInTone,
  brandImagesOn,
  qrOutlinePath,
  textFont,
  withoutEmoji,
  wrapWords,
  type SiteBrand,
} from "@petitions/rendering";

export interface FlyerSpec {
  siteName: string;
  headline: string;
  title: string;
  /** The petition's summary: the ask, in a line or two. */
  summary?: string;
  author?: string;
  /** The author's public name alone, for the PDF's Author field. */
  authorName?: string;
  /** The sign-by date. Only what stays true once printed: no count, no signatures left, no progress bar. */
  deadline?: string;
  scan: string;
  /** The reassurance line beside the code. */
  free?: string;
  address: string;
  /** The document's language, for the PDF's metadata. */
  lang?: string;
  /** The QR code's modules, row by row (true = dark). */
  modules: boolean[][];
  /** The operator's logo and name font, where the site has them. */
  brand: SiteBrand;
}

/** The TrueType files (apps/server/static/fonts/, and the operator's name font), as bytes. */
export interface FlyerFontFiles {
  regular: Uint8Array;
  bold: Uint8Array;
  wordmark: Uint8Array;
}
/** The files the flyer embeds: the bundled ones, or the operator's where the site has its own. */
export const flyerFontFiles = (brand: SiteBrand): Record<keyof FlyerFontFiles, string> => ({
  regular: textFont(brand).regular,
  bold: textFont(brand).bold,
  wordmark: brand.nameFont?.src ?? "/static/fonts/LibreCaslonText-Bold.ttf",
});
/** The PNGs of the operator's images, where the site has them. */
export type FlyerImages = { [Key in (typeof BRAND_PICTURES)[number]]?: Uint8Array | undefined };
/** Fixed subset tags, so the same flyer comes out byte for byte the same (pdf-lib would add a random suffix). */
const subsetNames = ({ nameFont, textFont }: SiteBrand): Record<keyof FlyerFontFiles, string> => ({
  regular: textFont ? "PETSRG+TextFont-Regular" : "PETSRG+PublicSans-Regular",
  bold: textFont ? "PETSBD+TextFont-Bold" : "PETSBD+PublicSans-Bold",
  wordmark: nameFont ? "PETSWM+NameFont" : "PETSWM+LibreCaslonText-Bold",
});

/** A5 in PDF points (148 × 210 mm); margins of 12 mm. */
const [WIDTH, HEIGHT] = [419.53, 595.28];
const MARGIN = 34;
/** The brand band at the top. */
const BAND = 68;
const MM = 72 / 25.4;
/** A `#rrggbb` brand colour as a PDF colour. */
const fromHex = (hex: string) =>
  rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255);
const INK = rgb(27 / 255, 34 / 255, 39 / 255);
const MUTED = rgb(61 / 255, 69 / 255, 78 / 255);

/** Letters with no decomposition into a base letter and an accent. */
const PLAIN: Record<string, string> = { ł: "l", Ł: "L", đ: "d", Đ: "D", ħ: "h", Ħ: "H", ı: "i", ŧ: "t", Ŧ: "T" };
const sets = new WeakMap<PDFFont, Set<number>>();
/**
 * The text as the font can print it: a letter the font lacks is written without its accent when the bare
 * letter is there (only with the standard fonts), and what is left (emoji, arrows) is left out rather than
 * shown as boxes.
 */
function printable(font: PDFFont, text: string): string {
  let set = sets.get(font);
  if (!set) sets.set(font, (set = new Set(font.getCharacterSet())));
  const has = (char: string) => Array.from(char).every((one) => set.has(one.codePointAt(0)!));
  // Composed first: the embedded fonts draw one glyph per character, with no accent placement of their own.
  return Array.from(text.normalize("NFC"))
    .map((char) => {
      if (has(char)) return char;
      const bare = PLAIN[char] ?? char.normalize("NFD").replace(/\p{M}/gu, "");
      return bare && has(bare) ? bare : "";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function wrap(
  font: PDFFont,
  text: string,
  size: number,
  width: number,
  max: number,
): { lines: string[]; fits: boolean } {
  const lines = wrapWords(text, (part) => font.widthOfTextAtSize(part, size) <= width);
  if (lines.length > max) {
    const kept = lines.slice(0, max);
    let last = kept[max - 1]!.replace(/[\s,.;:–-]+$/, "");
    while (last && font.widthOfTextAtSize(`${last}…`, size) > width) last = Array.from(last).slice(0, -1).join("");
    kept[max - 1] = `${last}…`;
    return { lines: kept, fits: false };
  }
  return { lines, fits: true };
}

/** The clear space above a strip along the foot: a line of the words under the code. */
const LINE = 16;
/** The code's clear space (8.5 mm); its side is set per page (60 to 80 mm, modules of 1.6 mm or more). */
const QUIET = 8.5 * MM;

/**
 * The page, top to bottom: the brand band; "ASSINE ESTA PETIÇÃO" large; the whole title and its author (the
 * ask too, when it fits whole); the framed code with 8.5 mm of clear space, the address under it in 16 pt,
 * then what to do; and a band at the foot with the deadline. The bands run to the paper's edge; every word
 * stays at least 12 mm inside it. A flyer on paper of its tone has no bands: the name stands large at the top.
 */
function draw(
  page: PDFPage,
  fonts: { regular: PDFFont; bold: PDFFont; wordmark: PDFFont },
  images: { [Key in keyof FlyerImages]?: { image: PDFImage; aspect: number } },
  spec: FlyerSpec,
): void {
  const { regular, bold, wordmark } = fonts;
  const tone = spec.brand.flyer ?? { ...builtInTone(spec.brand), paper: false };
  const [band, ink, highlight] = [fromHex(tone.background), fromHex(tone.ink), fromHex(tone.highlight)];
  const { logo, nameImage, footerImage } = brandImagesOn(images, tone.dark);
  // On white paper the bands are in the tone, the headline and the address in the accent; on paper of the tone,
  // every word is in the tone's colours.
  const [body, muted, accent] = tone.paper
    ? [ink, ink, highlight]
    : [INK, MUTED, fromHex((spec.brand.colours ?? BRAND).light.accent)];
  const deadline = spec.brand.hides?.deadline ? undefined : spec.deadline;
  const author = spec.brand.hides?.author ? undefined : spec.author;
  const { weight, tracking } = spec.brand.textFont?.heading ?? { weight: 700, tracking: 0 };
  const heading = weight < 600 ? regular : bold;
  // On paper of a tone the white under the code has air above and below it, and the ask a gap under the title.
  const [gap, above, below] = tone.paper ? [6, 8, 6] : [0, 0, 0];
  // The name's image alone, large, takes the mark's place.
  const lone = tone.paper && nameImage;
  // Positions are measured from the top of the page; PDF counts from the bottom.
  const at = (top: number) => HEIGHT - top;
  const text = (value: string, x: number, top: number, size: number, font: PDFFont, color = body) =>
    page.drawText(printable(font, value), { x, y: at(top), size, font, color });
  const centred = (value: string, top: number, size: number, font: PDFFont, color = body) => {
    const clean = printable(font, value);
    page.drawText(clean, { x: (WIDTH - font.widthOfTextAtSize(clean, size)) / 2, y: at(top), size, font, color });
  };
  const measure = WIDTH - 2 * MARGIN;
  // Brand band with the logo tile, or the operator's logo.
  const head = tone.paper ? HEIGHT : BAND;
  page.drawRectangle({ x: 0, y: HEIGHT - head, width: WIDTH, height: head, color: band });
  const markWidth = lone ? 0 : 32 * (logo?.aspect ?? 1) + 12;
  if (logo && !lone) page.drawImage(logo.image, { x: MARGIN, y: HEIGHT - 50, width: markWidth - 12, height: 32 });
  else if (!lone) {
    page.drawRectangle({ x: MARGIN, y: HEIGHT - 50, width: 32, height: 32, color: ink });
    page.drawSvgPath(SIGNING_MARK, {
      x: MARGIN,
      y: HEIGHT - 18,
      scale: 32 / 32,
      borderColor: band,
      borderWidth: MARK_STROKE,
      borderLineCap: 1,
    });
  }
  /**
   * The site's name on the baseline `y`, from the mark or up to `right`: typed at `size`, or the operator's image,
   * as tall beside type of that size as the mark is in the band.
   */
  const siteName = (y: number, size: number, right?: number) => {
    const typed = printable(wordmark, spec.siteName);
    const height = (size * 32) / 22;
    const width = nameImage ? height * nameImage.aspect : wordmark.widthOfTextAtSize(typed, size);
    const x = right === undefined ? MARGIN + markWidth : right - width;
    if (nameImage) page.drawImage(nameImage.image, { x, y: y - (height * 9) / 32, width, height });
    else page.drawText(typed, { x, y, size, font: wordmark, color: ink });
  };
  if (lone) siteName(at(61), 27.5);
  else siteName(at(41), 22);
  // Room under the band before the headline, so the header does not crowd it.
  let top = BAND + 44;
  text(spec.headline.toUpperCase(), MARGIN, top, 24, bold, accent);
  if (deadline) {
    top += 26;
    text(deadline, MARGIN, top, 18, bold);
  }
  // The title: as large as fits in three lines (never cut while a smaller size fits).
  let size = 16;
  let title = wrap(heading, printable(heading, spec.title), size, measure, 4);
  for (const step of [26, 24, 22, 20, 18, 16]) {
    const attempt = wrap(heading, printable(heading, spec.title), step, measure, 3);
    if (attempt.fits) {
      size = step;
      title = attempt;
      break;
    }
  }
  top += 14;
  if (tracking) page.pushOperators(setCharacterSpacing(tracking * size));
  for (const line of title.lines) {
    top += size * 1.12;
    text(line, MARGIN, top, size, heading);
  }
  if (tracking) page.pushOperators(setCharacterSpacing(0));
  if (author) {
    top += 16;
    text(wrap(regular, printable(regular, author), 11, measure, 1).lines[0]!, MARGIN, top, 11, regular, muted);
  }
  // The code block (clear space, code, clear space, address, what to do) right under the title: the
  // code grows (60 to 80 mm) to take the room left above the foot, so no blank strip gathers.
  const scan = wrap(bold, printable(bold, spec.scan), 14, measure, 2).lines;
  const free = spec.free ? wrap(regular, printable(regular, spec.free), 16, measure, 2).lines : [];
  const address = printable(bold, spec.address);
  const addressSize = Math.max(11, Math.min(16, (16 * measure) / bold.widthOfTextAtSize(address, 16)));
  // Too long for one line even at 11 pt: the address goes on over a second line, never past the margin.
  const addressLines = wrap(bold, address, addressSize, measure, 2).lines;
  const fixedBelow =
    above + QUIET + QUIET + below + addressLines.length * 16 + scan.length * 18 + free.length * 20 + 12;
  // The operator's strip lies along the foot in the band's place, as wide as the page, a line clear of the words;
  // a page too full for it at the smallest code keeps the band.
  const stripHeight = footerImage ? WIDTH / footerImage.aspect : 0;
  const stripFits = (from: number) => HEIGHT - stripHeight - LINE - from - fixedBelow >= 60 * MM;
  // The ask only when it fits whole in two lines and the title left room (never cut mid-clause), and the strip
  // does not need its lines.
  const ask = spec.summary ? wrap(regular, printable(regular, spec.summary), 11, measure, 2) : undefined;
  const asked = ask?.fits && title.lines.length < 3 ? ask.lines : [];
  if (asked.length && (!footerImage || !stripFits(top) || stripFits(top + gap + asked.length * 15))) {
    top += gap;
    for (const line of asked) {
      top += 15;
      text(line, MARGIN, top, 11, regular);
    }
  }
  const strip = footerImage && stripFits(top) ? footerImage : undefined;
  const foot = strip ? stripHeight + LINE : 34 + 8;
  const QR_SIDE = Math.max(60 * MM, Math.min(80 * MM, HEIGHT - foot - top - fixedBelow));
  top += above + QUIET;
  const left = (WIDTH - QR_SIDE) / 2;
  const count = spec.modules.length;
  // On paper of a tone the code keeps white under it and half its clear space around it.
  if (tone.paper)
    page.drawRectangle({
      x: left - QUIET / 2,
      y: at(top + QR_SIDE + QUIET / 2),
      width: QR_SIDE + QUIET,
      height: QR_SIDE + QUIET,
      color: rgb(1, 1, 1),
    });
  page.drawSvgPath(
    qrOutlinePath((row, col) => spec.modules[row]![col]!, count, 0, 1),
    {
      x: left,
      y: at(top),
      scale: QR_SIDE / count,
      color: rgb(0, 0, 0),
      borderWidth: 0,
    },
  );
  top += QR_SIDE + QUIET + below + 12;
  for (const [index, line] of addressLines.entries()) {
    if (index) top += 16;
    centred(line, top, addressSize, bold, accent);
  }
  for (const line of scan) {
    top += 18;
    centred(line, top, 14, bold);
  }
  for (const line of free) {
    top += 20;
    centred(line, top, 16, regular, muted);
  }
  if (strip) {
    page.drawImage(strip.image, { x: 0, y: 0, width: WIDTH, height: stripHeight });
    return;
  }
  page.drawRectangle({ x: 0, y: 0, width: WIDTH, height: 34, color: band });
  if (deadline) page.drawText(printable(bold, deadline), { x: MARGIN, y: 13, size: 12, font: bold, color: highlight });
  siteName(13, 12, WIDTH - MARGIN);
}

/** The font reader pdf-lib embeds with (`trueTypeKit`), passed in by the worker that has the font files. */
type Fontkit = Parameters<PDFDocument["registerFontkit"]>[0];

/**
 * The flyer's PDF bytes. With `fonts` (and `fontkit` to read them) the text is set in the site's typefaces,
 * embedded as subsets; without, in the standard fonts.
 */
export async function flyerPdf(
  spec: FlyerSpec,
  fonts?: { files: FlyerFontFiles; fontkit: Fontkit },
  images: FlyerImages = {},
): Promise<Uint8Array> {
  // No creation date or producer details: the file says nothing about who made it or when.
  const document = await PDFDocument.create({ updateMetadata: false });
  let regular: PDFFont, bold: PDFFont, wordmark: PDFFont;
  if (fonts) {
    document.registerFontkit(fonts.fontkit);
    const embed = (face: keyof FlyerFontFiles) =>
      document.embedFont(fonts.files[face], { subset: true, customName: subsetNames(spec.brand)[face] });
    [regular, bold, wordmark] = await Promise.all([embed("regular"), embed("bold"), embed("wordmark")]);
  } else {
    regular = await document.embedFont(StandardFonts.Helvetica);
    bold = await document.embedFont(StandardFonts.HelveticaBold);
    // The standard bold serif stands in for Libre Caslon Text.
    wordmark = await document.embedFont(StandardFonts.TimesRomanBold);
  }
  // A title and a language, so screen readers and document lists name the file properly.
  // Metadata in plain words (no emoji): title, subject, author (the petition's public author) and language.
  document.setTitle(withoutEmoji(`${spec.headline}: ${spec.title}`));
  if (spec.summary) document.setSubject(withoutEmoji(spec.summary));
  if (spec.authorName) document.setAuthor(withoutEmoji(spec.authorName));
  if (spec.lang) document.setLanguage(spec.lang);
  const pictures: Parameters<typeof draw>[2] = {};
  for (const key of BRAND_PICTURES) {
    const [png, facts] = [images[key], spec.brand[key]];
    if (png && facts) pictures[key] = { image: await document.embedPng(png), aspect: facts.aspect };
  }
  draw(document.addPage([WIDTH, HEIGHT]), { regular, bold, wordmark }, pictures, spec);
  // Plain objects, no object streams: older PDF readers read them.
  return document.save({ useObjectStreams: false });
}
