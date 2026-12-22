// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Draws delivery-list pages on a 2D canvas, A4 at about 200 DPI; signer text stays raster-only. */
import { LINE_BREAKERS } from "@petitions/core/constants";
import { CHARACTER_LIMITS, type FieldType } from "@petitions/core/field-model";
import { BRAND_FONT } from "../views/brand-font.ts";
import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PAPER_ACCENT,
  PAPER_INK,
  PAPER_MUTED,
  PAPER_RULE,
  PAPER_SOFT_ACCENT,
  PAPER_WHITE,
  PAPER_ZEBRA,
  PORTRAIT,
  LANDSCAPE,
  type PageSize,
} from "./paper.ts";

const MARGIN = 120;

/** The shipped face (`loadTextFont`), so a list breaks its lines alike on every device. */
const FONT = BRAND_FONT;

export type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface PageDecorations {
  footerText: string;
  pageLabel: string;
  exportId: string;
  /** 64 bits from HMAC(exportKey, exportId). */
  pattern: Uint8Array;
}

const BREAKERS = new RegExp(`[${LINE_BREAKERS}]+`, "gu");
/**
 * A signer's text as printed: a run of what one line cannot hold becomes a space, direction controls are dropped
 * and a letter keeps at most four combining marks, invisible joiners between them included, so no value reorders
 * its row or draws over other rows. An address (`lines`) keeps one line break where it had any.
 */
const printedLine = (text: string, lines?: boolean): string =>
  text
    .replace(BREAKERS, (run) => (lines && run.includes("\n") ? "\n" : " "))
    .replace(/\p{Bidi_C}|(?<=(?:\p{M}\p{Cf}*){4})[\p{M}\p{Cf}]+/gu, "");

/** Cover and section text: the same breaking as table cells, so no long word runs off the page. */
function wrapText(context: Context2D, text: string, width: number): string[] {
  return wrapCell(text, width, (piece) => context.measureText(piece).width).map((line) => line.trimEnd());
}

export function beginPage(context: Context2D, size: PageSize = PORTRAIT): void {
  context.fillStyle = PAPER_WHITE;
  context.fillRect(0, 0, size.width, size.height);
  context.textBaseline = "top";
  context.fillStyle = PAPER_ACCENT;
  context.fillRect(MARGIN, MARGIN - 38, 100, 5);
  context.fillStyle = PAPER_INK;
}

export function decoratePage(context: Context2D, decorations: PageDecorations, size: PageSize = PORTRAIT): void {
  const { width, height } = size;
  context.fillStyle = PAPER_RULE;
  context.fillRect(MARGIN, height - MARGIN + 12, width - 2 * MARGIN, 1);
  context.font = `24px ${FONT}`;
  context.fillStyle = PAPER_MUTED;
  context.textAlign = "right";
  context.fillText(decorations.pageLabel, width - MARGIN, height - MARGIN + 30);
  context.textAlign = "left";
  context.font = `18px ${FONT}`;
  context.fillText(decorations.footerText, MARGIN, height - MARGIN + 30);
  context.fillText(decorations.exportId, MARGIN, height - MARGIN + 65);
  // Per-export pattern: one small square per bit along the bottom margin.
  for (let bit = 0; bit < 64; bit++) {
    if ((decorations.pattern[bit >> 3]! >> (7 - (bit & 7))) & 1)
      context.fillRect(MARGIN + bit * 14, height - MARGIN + 90, 6, 6);
  }
}

export interface TextBlock {
  text: string;
  size: number;
  bold?: boolean;
  color?: string;
  keepWithNext?: boolean;
  gapAfter?: number;
}

/** Lays out text blocks across as many pages as needed; `newPage` returns the context for each new page. */
export function flowBlocks(blocks: readonly TextBlock[], newPage: () => Context2D): void {
  let context = newPage();
  let y = MARGIN;
  const width = PAGE_WIDTH - 2 * MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN - 60;
  for (const block of blocks) {
    const style = () => {
      context.font = `${block.bold ? "bold " : ""}${block.size}px ${FONT}`;
      context.fillStyle = block.color ?? PAPER_INK;
    };
    const turn = () => {
      context = newPage();
      style();
      y = MARGIN;
    };
    style();
    const lineHeight = Math.round(block.size * 1.4);
    if (block.keepWithNext && y + lineHeight * 3 > bottom) turn();
    for (const line of wrapText(context, block.text, width)) {
      if (y + lineHeight > bottom) turn();
      context.fillText(line, MARGIN, y);
      y += lineHeight;
    }
    y += block.gapAfter ?? 12;
  }
}

const TABLE_FONT_SIZE = 26;
/** A name is printed in the first of these sizes that keeps it to two lines. */
const NAME_SIZES = [26, 24, 22, 20];
const LINE_HEIGHT = 36;
const ROW_PADDING = 14;
const HEADING_HEIGHT = 60;
const COLUMN_GAP = 24;
/** The number column's room; a longer number pushes only its own row's first cell along. */
const NUMBER_ROOM = "0000";
/** The widest document number a form accepts: W is the widest of its characters in the list's font. */
const WIDEST_NUMBER = "W".repeat(CHARACTER_LIMITS.identityDocument);
/** Values are planned with a digit, about as wide as a capital, for each character they may hold. */
const PLANNING_CHARACTER = "0";
/** A name's column holds this many digits a line at its smallest size: two lines for a name at the limit in capitals. */
const NAME_LINE_CHARACTERS = 56;
/** A detail's column is planned for at most this many characters; a longer value wraps inside it. */
const DETAIL_CHARACTERS = 24;
/** Where a strike crosses a number, as a share of the type size: no digit has a bar there (a 4's would hide it). */
const STRIKE_HEIGHT = 0.28;
/** How far a strike runs past the number, as a share of the type size, so it reads as a strike on any digit. */
const STRIKE_TAIL = 0.3;

/** Width of a piece of text; a pure function in tests (characters × k), the canvas in the worker. */
export type Measure = (text: string) => number;

/**
 * Breaks one cell's text into lines no wider than `width`. Breaks at spaces first and
 * inside a long token only when it cannot fit on its own line. Nothing is dropped: each break at a
 * space keeps the space at the end of the line, so the lines joined give back the exact value.
 */
export function wrapCell(text: string, width: number, measure: Measure): string[] {
  const lines: string[] = [];
  const paragraphs = text.split("\n");
  for (const [index, paragraph] of paragraphs.entries()) {
    const ending = index < paragraphs.length - 1 ? "\n" : "";
    const pieces = paragraph.split(/(?<= )/); // words, each keeping its trailing space
    let line = "";
    const flush = () => {
      lines.push(line);
      line = "";
    };
    for (const piece of pieces) {
      if (measure((line + piece).trimEnd()) <= width) {
        line += piece;
        continue;
      }
      if (line) flush();
      if (measure(piece.trimEnd()) <= width) {
        line = piece;
        continue;
      }
      // A token wider than the column (a long document number): break it by characters.
      for (const character of piece) {
        if (line && measure((line + character).trimEnd()) > width) flush();
        line += character;
      }
    }
    lines.push(line + ending);
  }
  return lines;
}

/** One signature as the list prints it: one value per column, or a notice in their place. */
export interface TableRow {
  number: number;
  name: string;
  /** The document's short type and number, then any name the signer gave it; "" when the list prints no document. */
  document: string;
  details: string[];
  /** Printed on one line in place of the values, which then only decide where pages break. */
  notice?: string;
}

/** The list's headings, in its language, and what its columns make room for; "" for a column the list lacks. */
export interface TableHeadings {
  number: string;
  name: string;
  document: string;
  /** The other printed fields, in form order: their types' limits plan their columns. */
  details: { label: string; type: FieldType }[];
  documentTypes: string[];
}

/** A text drawn in a row: from `x`, on the row's `line`. */
interface Run {
  text: string;
  x: number;
  line: number;
  /** Slanted by the browser: only the upright faces are shipped. */
  italic?: boolean;
  struck?: boolean;
  size?: number;
}

interface LaidRow {
  runs: Run[];
  /** The lines it is drawn on: a row with a notice takes one. */
  lines: number;
  /** The lines it counts for where pages break: its values', notice or not. */
  reserved: number;
  /** The lines its following bands of columns start on, each under a thin rule. */
  bands: number[];
}

export interface TableLayout {
  size: PageSize;
  /** Where the cells after the number start: every band's first cell, and its rule. */
  start: number;
  header: LaidRow;
  /** Per page, its rows; a row taller than a page is in parts, each repeating its number. */
  pages: LaidRow[][];
}

/** A cell's lines: its text and, for a name, its size. */
type CellLines = { text: string; size?: number }[];

/** What a column prints: its heading, its value in a row, and how that value fills a width. */
interface ColumnSpec {
  label: string;
  value: (row: TableRow) => string;
  print: (text: string, width: number) => CellLines;
  planned: number;
}

interface Column extends ColumnSpec {
  /** 0 on the row's first line of columns; the later bands start under the name. */
  band: number;
  x: number;
  width: number;
}

const heightOf = (lines: number) => lines * LINE_HEIGHT + ROW_PADDING;
const spanOf = (specs: readonly ColumnSpec[]) =>
  specs.reduce((total, spec) => total + spec.planned + COLUMN_GAP, -COLUMN_GAP);

/** The name's lines in the largest of `NAME_SIZES` that keeps it to two (in the smallest, in full, if none does). */
function nameLines(name: string, width: number, measure: Measure): CellLines {
  const wrapAt = (size: number) => wrapCell(printedLine(name), (width * TABLE_FONT_SIZE) / size, measure);
  const size = NAME_SIZES.find((candidate) => wrapAt(candidate).length <= 2) ?? NAME_SIZES.at(-1)!;
  return wrapAt(size).map((text) => ({ text, size }));
}

/** The columns' specs, each planned for its field's limit and at least its heading's longest word. */
function specsOf(headings: TableHeadings, measure: Measure) {
  const longestWord = (label: string) => Math.max(0, ...label.split(/\s+/u).map(measure));
  const planning = (characters: number) => measure(PLANNING_CHARACTER.repeat(characters));
  const spec = (label: string, planned: number, value: ColumnSpec["value"], lines?: boolean): ColumnSpec => ({
    label,
    value,
    print: (text, width) => wrapCell(printedLine(text, lines), width, measure).map((line) => ({ text: line })),
    planned: Math.max(planned, longestWord(label)),
  });
  const smallest = NAME_SIZES.at(-1)!;
  const name: ColumnSpec[] = headings.name
    ? [
        {
          ...spec(headings.name, (planning(NAME_LINE_CHARACTERS) * smallest) / TABLE_FONT_SIZE, (row) => row.name),
          print: (text, width) => nameLines(text, width, measure),
        },
      ]
    : [];
  const details = headings.details.map(({ label, type }, index) =>
    spec(
      label,
      planning(Math.min(CHARACTER_LIMITS[type], DETAIL_CHARACTERS)),
      (row) => row.details[index] ?? "",
      type === "postalAddress",
    ),
  );
  const widestDocument = Math.max(
    ...["", ...headings.documentTypes].map((type) => measure(`${type} ${WIDEST_NUMBER}`)),
  );
  const document = headings.document ? [spec(headings.document, widestDocument, (row) => row.document)] : [];
  return { name, details, document };
}

/**
 * Sizing rule, from the form only so no row moves a column: each column planned for its field's limit (`specsOf`); the
 * name, the details that fit and the document share the first line and its spare width (not the document); the rest
 * follow on later lines from the name's column, each at the next first-line column start it fits from.
 */
function plan(size: PageSize, headings: TableHeadings, measure: Measure): Column[] {
  const { name, details, document } = specsOf(headings, measure);
  const start = MARGIN + Math.max(measure(NUMBER_ROOM), measure(headings.number)) + COLUMN_GAP;
  const right = size.width - MARGIN;
  const first = [...name];
  let placed = 0;
  while (placed < details.length && spanOf([...first, details[placed]!, ...document]) <= right - start)
    first.push(details[placed++]!);
  const share = (right - start - spanOf([...first, ...document])) / Math.max(1, first.length);
  const columns: Column[] = [];
  let x = start;
  for (const spec of [...first, ...document]) {
    const width = spec.planned + (first.includes(spec) ? share : 0);
    columns.push({ ...spec, band: 0, x, width });
    x += width + COLUMN_GAP;
  }
  const starts = columns.map((column) => column.x);
  let band = 0;
  for (const detail of details.slice(placed)) {
    let from = starts.find((slot) => slot >= x && slot + detail.planned <= right);
    if (from === undefined) {
      band += 1;
      from = start;
    }
    // It reaches the first-line column start past its planned width, or the right margin.
    x = from + detail.planned + COLUMN_GAP;
    const end = starts.find((slot) => slot >= x) ?? right + COLUMN_GAP;
    columns.push({ ...detail, band, x: from, width: end - COLUMN_GAP - from });
  }
  return columns;
}

/** The bands of `columns` filled with each column's lines, under the number; each band at least one line high. */
function laidBands(number: Run, columns: readonly Column[], cell: (column: Column) => CellLines): LaidRow {
  const runs = [number];
  const bands: number[] = [];
  let line = 0;
  for (let band = 0; band <= Math.max(...columns.map((column) => column.band)); band++) {
    if (band > 0) bands.push(line);
    const cells = columns.filter((column) => column.band === band).map((column) => ({ column, lines: cell(column) }));
    for (const { column, lines } of cells)
      lines.forEach((piece, offset) => {
        if (piece.text.trim()) runs.push({ ...piece, x: column.x, line: line + offset });
      });
    line += Math.max(1, ...cells.map(({ lines }) => lines.length));
  }
  return { runs, lines: line, reserved: line, bands };
}

/** A row's values in their columns, or its struck number and notice on one line, reserving its values' lines. */
function tableRow(row: TableRow, columns: readonly Column[], measure: Measure): LaidRow {
  const number = String(row.number);
  const first = columns[0]!;
  const push = Math.max(0, MARGIN + measure(number) + COLUMN_GAP - first.x);
  const own = columns.map((column) =>
    column === first ? { ...first, x: first.x + push, width: first.width - push } : column,
  );
  const values = laidBands({ text: number, x: MARGIN, line: 0 }, own, (column) =>
    column.print(column.value(row), column.width),
  );
  if (row.notice === undefined) return values;
  const runs = [
    { text: number, x: MARGIN, line: 0, struck: true },
    { text: row.notice, x: first.x + push, line: 0, italic: true },
  ];
  return { runs, lines: 1, reserved: values.reserved, bands: [] };
}

/** A row taller than a page, in parts of a page each; every later part starts with the row's number. */
function pageParts(row: LaidRow, available: number): LaidRow[] {
  const perPage = Math.max(2, Math.floor((available - ROW_PADDING) / LINE_HEIGHT));
  const part = (start: number, end: number, offset: number): LaidRow => {
    const moved = (line: number) => line - start + offset;
    return {
      runs: row.runs
        .filter((run) => run.line >= start && run.line < end)
        .map((run) => ({ ...run, line: moved(run.line) })),
      lines: Math.max(1, moved(Math.min(row.lines, end))),
      reserved: moved(Math.min(row.reserved, end)),
      bands: row.bands.filter((line) => line >= start && line < end).map(moved),
    };
  };
  const parts = [part(0, perPage, 0)];
  for (let start = perPage; start < row.reserved; start += perPage - 1) {
    const later = part(start, start + perPage - 1, 1);
    parts.push({ ...later, runs: [row.runs[0]!, ...later.runs] });
  }
  return parts;
}

/** Lays out the table before drawing, so the page count is known: every value in full, rows kept whole on a page. */
export function layoutTable(headings: TableHeadings, rows: readonly TableRow[], measure: Measure): TableLayout {
  const portrait = plan(PORTRAIT, headings, measure);
  const fits = portrait.every((column) => column.band === 0 && column.width >= column.planned);
  const size = fits ? PORTRAIT : LANDSCAPE;
  const columns = fits ? portrait : plan(LANDSCAPE, headings, measure);
  const header = laidBands({ text: headings.number, x: MARGIN, line: 0 }, columns, (column) =>
    wrapCell(column.label, column.width, measure).map((text) => ({ text })),
  );
  const available = size.height - 2 * MARGIN - 60 - HEADING_HEIGHT - heightOf(header.lines);
  const pages: LaidRow[][] = [];
  let current: LaidRow[] = [];
  let used = 0;
  for (const row of rows) {
    for (const part of pageParts(tableRow(row, columns, measure), available)) {
      if (current.length > 0 && used + heightOf(part.reserved) > available) {
        pages.push(current);
        current = [];
        used = 0;
      }
      current.push(part);
      used += heightOf(part.reserved);
    }
  }
  pages.push(current);
  return { size, start: columns[0]!.x, header, pages };
}

/** Sets the table font, so `measure` and drawing agree. */
export function tableFont(context: Context2D, bold = false): void {
  context.font = `${bold ? "bold " : ""}${TABLE_FONT_SIZE}px ${FONT}`;
}

export function drawTablePage(
  context: Context2D,
  heading: string,
  layout: TableLayout,
  page: TableLayout["pages"][number],
): void {
  const width = layout.size.width - 2 * MARGIN;
  let y = MARGIN;
  context.font = `bold 30px ${FONT}`;
  context.fillStyle = PAPER_ACCENT;
  context.fillText(heading, MARGIN, y);
  y += HEADING_HEIGHT;
  let rowIndex = 0;
  const drawRow = (row: LaidRow, header: boolean) => {
    context.fillStyle = header ? PAPER_SOFT_ACCENT : rowIndex++ % 2 ? PAPER_ZEBRA : PAPER_WHITE;
    const height = heightOf(row.lines);
    context.fillRect(MARGIN, y - 8, width, height);
    context.fillStyle = PAPER_RULE;
    for (const line of row.bands)
      context.fillRect(layout.start, y + line * LINE_HEIGHT - 5, MARGIN + width - layout.start, 1);
    for (const run of row.runs) {
      const size = run.size ?? TABLE_FONT_SIZE;
      context.font = `${run.italic ? "italic " : ""}${header ? "bold " : ""}${size}px ${FONT}`;
      context.fillStyle = header ? PAPER_ACCENT : PAPER_INK;
      const text = run.text.trimEnd();
      const top = y + run.line * LINE_HEIGHT;
      context.fillText(text, run.x, top);
      if (run.struck) {
        const length = context.measureText(text).width + size * STRIKE_TAIL;
        context.fillRect(run.x, top + Math.round(size * STRIKE_HEIGHT), length, 2);
      }
    }
    y += height;
    context.fillStyle = PAPER_RULE;
    context.fillRect(MARGIN, y - ROW_PADDING / 2, width, 1);
  };
  drawRow(layout.header, true);
  for (const row of page) drawRow(row, false);
}
