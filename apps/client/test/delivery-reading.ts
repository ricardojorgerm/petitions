// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Reads drawn delivery pages back from what was drawn on them: every text with its box and colour, the one-pixel
 * rules, and, on a table page, its columns and rows. It knows nothing of the layout code: rows lie between the rules
 * that span the table, a rule that starts further in splits a row (and the header) into bands of columns, and a band's
 * columns are where its header texts start. The printable area ends at the footer's rule. Shared by the Node tests (a
 * measured stand-in canvas) and the browser spec (a real canvas and font).
 */
import { PDFDocument } from "pdf-lib";

export interface DrawnText {
  text: string;
  /** The left edge of the text's box, whatever its alignment. */
  x: number;
  y: number;
  width: number;
  size: number;
  bold: boolean;
  font: string;
  color: string;
}

export interface DrawnPage {
  width: number;
  height: number;
  texts: DrawnText[];
  /** Filled rectangles one pixel high or less: the row rules and the footer's. */
  rules: { x: number; y: number; width: number }[];
  /** Filled rectangles two pixels high: strokes through a text. */
  strikes?: { x: number; y: number; width: number }[];
}

/** One signature's row as printed, joined across every page it is printed on (continued rows). */
export interface PrintedRow {
  number: string;
  /** Each signer field's lines, by its column's header label, with the spaces taken out. */
  cells: Map<string, string[]>;
  /** The pages the row was printed on (0-based, all pages counted). */
  pages: number[];
}

export interface ReadList {
  /** Per table page: its header labels' lines, one entry per column in reading order, and whether it is landscape. */
  tables: { page: number; headers: string[][]; landscape: boolean }[];
  rows: PrintedRow[];
  /** Every text drawn outside its cell, over another, or below the printable area. */
  violations: string[];
}

/** A header label as a key: its text without the spaces where it may have wrapped. */
export const labelKey = (label: string): string => label.replace(/\s+/gu, "");

type Context = { font: string; textAlign: string; fillStyle: unknown; measureText(text: string): { width: number } };

/**
 * Wraps `context` so every text and thin rule drawn on it is recorded into `page`, measured with the context's
 * own font at the moment it was drawn. All other calls pass through.
 */
export function recording<T extends object>(context: T, page: DrawnPage): T {
  return new Proxy(context, {
    get(target, key) {
      const drawing = target as unknown as Context;
      if (key === "fillText")
        return (text: string, x: number, y: number) => {
          const width = drawing.measureText(text).width;
          const size = Number(/(\d+(?:\.\d+)?)px/.exec(drawing.font)?.[1] ?? 0);
          const left = drawing.textAlign === "right" ? x - width : x;
          const bold = /\bbold\b/.test(drawing.font);
          page.texts.push({
            text,
            x: left,
            y,
            width,
            size,
            bold,
            font: drawing.font,
            color: String(drawing.fillStyle),
          });
          (Reflect.get(target, key, target) as (...args: unknown[]) => void).call(target, text, x, y);
        };
      if (key === "fillRect")
        return (x: number, y: number, width: number, height: number) => {
          if (height <= 1) page.rules.push({ x, y, width });
          else if (height === 2) (page.strikes ??= []).push({ x, y, width });
          (Reflect.get(target, key, target) as (...args: unknown[]) => void).call(target, x, y, width, height);
        };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
}

const intersects = (a: DrawnText, b: DrawnText) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.size && b.y < a.y + a.size;

/** Texts drawn over each other anywhere on the page (empty texts draw nothing). */
function overlaps(page: DrawnPage, index: number): string[] {
  const inked = page.texts.filter((text) => text.text.trim() && text.width > 0);
  const found: string[] = [];
  for (let first = 0; first < inked.length; first++)
    for (let second = first + 1; second < inked.length; second++)
      if (intersects(inked[first]!, inked[second]!))
        found.push(`page ${index + 1}: "${inked[first]!.text}" overlaps "${inked[second]!.text}"`);
  return found;
}

/** A band of a row or of the header: the texts between two rules. */
interface Band {
  top: number;
  bottom: number;
  texts: DrawnText[];
}

/**
 * A page's parts as drawn: its footer rule, and on a table page its header and rows, each split into bands by the rules
 * that start inside the table, and each header band's columns.
 */
function partsOf(page: DrawnPage) {
  const rules = [...page.rules].sort((a, b) => a.y - b.y);
  const footer = rules.pop();
  const lines = rules.filter((rule) => rule.x === footer?.x);
  if (!footer || lines.length === 0) return { footer, table: undefined };
  const splits = rules.filter((rule) => rule.x !== footer.x).map((rule) => rule.y);
  // Below the page's heading (its topmost text) and above the footer: the header, then the rows.
  const heading = Math.min(...page.texts.map((text) => text.y));
  const cellTexts = page.texts.filter((text) => text.y > heading && text.y < footer.y);
  const bandsOf = (top: number, bottom: number): Band[] => {
    const cuts = [top, ...splits.filter((y) => y > top && y < bottom), bottom];
    return cuts.slice(1).map((end, index) => ({
      top: cuts[index]!,
      bottom: end,
      texts: cellTexts.filter((text) => text.y > cuts[index]! && text.y < end),
    }));
  };
  const headerTop = Math.min(...cellTexts.filter((text) => text.y < lines[0]!.y).map((text) => text.y)) - 1;
  const header = bandsOf(headerTop, lines[0]!.y).map((band) => ({
    ...band,
    lefts: [...new Set(band.texts.map((text) => text.x))].sort((a, b) => a - b),
  }));
  const rows = lines.slice(0, -1).map((rule, index) => ({
    top: rule.y,
    bottom: lines[index + 1]!.y,
    bands: bandsOf(rule.y, lines[index + 1]!.y),
  }));
  return { footer, table: { header, rows, right: lines[0]!.x + lines[0]!.width } };
}

const linesAt = (texts: DrawnText[], left: number) =>
  texts
    .filter((text) => text.x === left)
    .sort((a, b) => a.y - b.y)
    .map((text) => text.text);

/**
 * Reads the table pages among `pages`: a table page is one with rules across the table above its footer's. A row's
 * lines are joined across every page that prints its number, as a row taller than a page continues on the next.
 */
export function readList(pages: readonly DrawnPage[]): ReadList {
  const read: ReadList = { tables: [], rows: [], violations: [] };
  const byNumber = new Map<string, PrintedRow>();
  pages.forEach((page, index) => {
    read.violations.push(...overlaps(page, index));
    const { footer, table } = partsOf(page);
    if (!footer || !table) return;
    const { header, rows, right } = table;
    const labels = header.map((band) => band.lefts.map((left) => linesAt(band.texts, left)));
    read.tables.push({ page: index, headers: labels.flat(), landscape: page.width > page.height });
    for (const text of page.texts)
      if (text.y >= footer.y && text.size === header[0]?.texts[0]?.size)
        read.violations.push(`page ${index + 1}: "${text.text}" is drawn below the printable area`);
    const placed = (band: Band, lefts: readonly number[] = []) => {
      for (const text of band.texts) {
        const where = `page ${index + 1}: "${text.text}"`;
        const column = lefts.indexOf(text.x);
        if (column < 0) read.violations.push(`${where} starts outside every column`);
        else if (text.x + text.width > (lefts[column + 1] ?? right))
          read.violations.push(`${where} runs into the next cell`);
        if (text.y + text.size > band.bottom) read.violations.push(`${where} crosses its band's rule`);
      }
    };
    header.forEach((band) => placed(band, band.lefts));
    for (const row of rows) {
      row.bands.forEach((band, number) => placed(band, header[number]?.lefts));
      const numberText = linesAt(row.bands[0]!.texts, header[0]!.lefts[0]!).join(" ");
      let printed = byNumber.get(numberText);
      if (!printed) {
        printed = { number: numberText, cells: new Map(), pages: [] };
        byNumber.set(numberText, printed);
        read.rows.push(printed);
      }
      printed.pages.push(index);
      // The number repeats on every page of the row; the rest goes on, band by band.
      row.bands.forEach((band, number) =>
        header[number]?.lefts.forEach((left, column) => {
          if (number === 0 && column === 0) return;
          const key = labelKey(labels[number]![column]!.join(" "));
          printed.cells.set(key, [...(printed.cells.get(key) ?? []), ...linesAt(band.texts, left)]);
        }),
      );
    }
  });
  return read;
}

/** A glyph may reach this far past its measured box (side bearings) without being drawn outside its place. */
const OVERHANG = 4;

/**
 * Ink where none belongs, read from the page's pixels: in the side margins outside the footer rule's span, and, on a
 * table page, just before each column in every band of the header and the rows, where the pixels must look like the
 * row's empty right edge. This catches glyphs drawn wider than they measured (fallback fonts, combining marks), which
 * no drawn box shows.
 */
export function strayInk(page: DrawnPage, image: { data: Uint8ClampedArray; width: number }, label: string): string[] {
  const words = new Uint32Array(image.data.buffer, image.data.byteOffset, image.data.length / 4);
  const pixel = (x: number, y: number) => words[y * image.width + x];
  const { footer, table } = partsOf(page);
  if (!footer) return [`${label}: no footer rule`];
  const found: string[] = [];
  const white = 0xffffffff;
  for (let y = 0; y < page.height; y++) {
    for (let x = 0; x < Math.floor(footer.x) - OVERHANG; x++)
      if (pixel(x, y) !== white) found.push(`${label}: ink in the left margin at ${x},${y}`);
    for (let x = Math.ceil(footer.x + footer.width) + OVERHANG; x < page.width; x++)
      if (pixel(x, y) !== white) found.push(`${label}: ink in the right margin at ${x},${y}`);
  }
  if (table) {
    const edge = Math.floor(table.right) - 1;
    const bands = [table.header, ...table.rows.map((row) => row.bands)];
    for (const row of bands)
      row.forEach((band, number) => {
        for (const left of table.header[number]?.lefts.filter((x) => x > footer.x) ?? [])
          for (let y = Math.ceil(band.top) + 1; y < band.bottom; y++)
            for (let x = Math.floor(left) - OVERHANG; x < Math.floor(left) - 1; x++)
              if (pixel(x, y) !== pixel(edge, y)) found.push(`${label}: ink between columns at ${x},${y}`);
      });
  }
  return found.slice(0, 20);
}

/** The width and height of each page of a PDF, in points. */
export async function pdfPageSizes(bytes: Uint8Array): Promise<{ width: number; height: number }[]> {
  const document = await PDFDocument.load(bytes);
  return document.getPages().map((page) => page.getSize());
}

/**
 * Whether `lines`, drawn one under the other, print exactly `value`: every character in order, nothing added,
 * and only the spaces or line breaks where a line ended left out.
 */
export function printsInFull(value: string, lines: readonly string[]): boolean {
  let rest = value;
  for (const line of lines) {
    rest = rest.replace(/^\s+/u, "");
    if (!rest.startsWith(line)) return false;
    rest = rest.slice(line.length);
  }
  return rest.trim() === "";
}
