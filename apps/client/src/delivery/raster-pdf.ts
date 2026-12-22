// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A PDF of drawn pages, written page by page: each page is one full-sheet image (the canvas pixels in the nearest of
 * the list's 16 colours, FlateDecode), handed out as finished bytes. Only the objects' offsets are kept, never the pages.
 * Its reader takes back only what this writer writes.
 */
import { PDF_OPENING } from "@petitions/core/shared-lists";
import { bytesEqual, concatBytes } from "@petitions/crypto";
import { LANDSCAPE, PAPER_PALETTE, PORTRAIT } from "./paper.ts";

export interface RasterPdfMetadata {
  petitionId: string;
  versionHash: string;
  exportNo: number;
  day: string;
  fieldIds: string[];
}

/** A drawn page's pixels, RGBA as a canvas gives them (an `ImageData`). */
export interface PagePixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A4 in points: a page drawn wider than tall is printed on a landscape sheet. */
const A4_SHORT = 595.28;
const A4_LONG = 841.89;
/** Objects 1 to 3 are written last, once every page is known; pages take three objects each from 4. */
const CATALOG = 1;
const PAGE_TREE = 2;
const INFORMATION = 3;

/** A text string any reader decodes alike: UTF-16BE in hex, after its byte-order mark. */
const textString = (value: string) =>
  `<FEFF${Array.from({ length: value.length }, (_, index) => value.charCodeAt(index).toString(16).padStart(4, "0")).join("")}>`;

/** Pixels turned into palette indexes and compressed at a time, in whole rows: a page's indexes are never held whole. */
const CHUNK_PIXELS = 2 ** 18;
/** Colours whose nearest palette colour a page remembers, at most: its letters' edges hold a few thousand. */
const REMEMBERED_COLOURS = 4096;
const PALETTE = PAPER_PALETTE.map((hex) => Number.parseInt(hex.slice(1), 16));
const COLOUR_SPACE = `[/Indexed /DeviceRGB ${PALETTE.length - 1} <${PAPER_PALETTE.map((hex) => hex.slice(1)).join("")}>]`;

/** Squared distance between two `0xrrggbb` colours. */
const distance = (one: number, other: number) =>
  [16, 8, 0].reduce((sum, shift) => sum + (((one >> shift) & 255) - ((other >> shift) & 255)) ** 2, 0);

/** The palette index of the colour nearest `colour`: a palette colour is its own. */
function nearest(colour: number): number {
  const distances = PALETTE.map((entry) => distance(entry, colour));
  return distances.indexOf(Math.min(...distances));
}

/**
 * A drawn page's pixels (every page is drawn opaque) as palette indexes, two to a byte, each row padded to a whole
 * byte; deflated, as `RasterPdf.page` takes them.
 */
export async function deflatedIndexes({ data, width }: PagePixels): Promise<Blob> {
  const compression = new CompressionStream("deflate");
  const compressed = new Response(compression.readable).blob();
  const writer = compression.writable.getWriter();
  const known = new Map<number, number>();
  const rowBytes = Math.ceil(width / 2);
  const chunkRows = Math.max(1, Math.floor(CHUNK_PIXELS / width));
  for (let firstRow = 0; firstRow * width * 4 < data.length; firstRow += chunkRows) {
    const rgba = data.subarray(firstRow * width * 4, (firstRow + chunkRows) * width * 4);
    const packed = new Uint8Array((rgba.length / 4 / width) * rowBytes);
    let previous = -1;
    let index = 0;
    for (let pixel = 0; pixel < rgba.length / 4; pixel++) {
      const colour = (rgba[pixel * 4]! << 16) | (rgba[pixel * 4 + 1]! << 8) | rgba[pixel * 4 + 2]!;
      // A run of one colour (most of a page is paper) looks it up once.
      if (colour !== previous) {
        index = known.get(colour) ?? nearest(colour);
        if (known.size >= REMEMBERED_COLOURS) known.clear();
        known.set(colour, index);
        previous = colour;
      }
      const column = pixel % width;
      const at = Math.floor(pixel / width) * rowBytes + (column >> 1);
      packed[at] = packed[at]! | (column % 2 ? index : index << 4);
    }
    await writer.write(packed);
  }
  await writer.close();
  return compressed;
}

export class RasterPdf {
  /** Each object's byte offset, by its number. */
  private readonly offsets: number[] = [];
  private readonly pages: number[] = [];
  private written = 0;

  /** Each page adds three 20-byte cross-reference lines and one page-tree reference. */
  get endingLimit(): number {
    return 512 + 80 * this.pages.length + SUBJECT_BYTES;
  }

  /** The file's last bytes, which describe it with `metadata`. */
  finish(metadata: RasterPdfMetadata): Blob {
    return this.ending(
      JSON.stringify({ format: "petitions/raster-export/v1", ...metadata, pageCount: this.pages.length }),
    );
  }

  /**
   * The file's next bytes: a page showing, on a whole A4 sheet, an image of `width` by `height` whose deflated palette
   * indexes are `pixels`. The first page's bytes start the file.
   */
  page(width: number, height: number, pixels: Blob): Blob {
    const imageObject = 4 + 3 * this.pages.length;
    const [contents, page] = [imageObject + 1, imageObject + 2];
    const [sheetWidth, sheetHeight] = width > height ? [A4_LONG, A4_SHORT] : [A4_SHORT, A4_LONG];
    const drawing = `q ${sheetWidth} 0 0 ${sheetHeight} 0 0 cm /Page Do Q`;
    // In file order: each part counts its bytes as it is added, so every object's offset is right.
    const parts = [
      this.add(new Blob(this.written === 0 ? [PDF_OPENING] : [])),
      this.object(
        imageObject,
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${COLOUR_SPACE} /BitsPerComponent 4 /Filter /FlateDecode /Length ${pixels.size} >>\nstream\n`,
      ),
      this.add(pixels),
      this.add("\nendstream\nendobj\n"),
      this.object(contents, `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream\nendobj\n`),
      this.object(
        page,
        `<< /Type /Page /Parent ${PAGE_TREE} 0 R /MediaBox [0 0 ${sheetWidth} ${sheetHeight}] /Resources << /XObject << /Page ${imageObject} 0 R >> >> /Contents ${contents} 0 R >>\nendobj\n`,
      ),
    ];
    this.pages.push(page);
    return new Blob(parts);
  }

  /** The file's last bytes: its page tree, information (whose subject is `subject`), catalogue and cross-reference table. */
  ending(subject: string): Blob {
    const objects = [
      this.object(
        PAGE_TREE,
        `<< /Type /Pages /Count ${this.pages.length} /Kids [${this.pages.map((page) => `${page} 0 R`).join(" ")}] >>\nendobj\n`,
      ),
      this.object(
        INFORMATION,
        `<< /Producer ${textString("Petitions raster export")} /Subject ${textString(subject)} >>\nendobj\n`,
      ),
      this.object(CATALOG, `<< /Type /Catalog /Pages ${PAGE_TREE} 0 R >>\nendobj\n`),
    ];
    const size = this.offsets.length;
    const entries = this.offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`);
    const table = `xref\n0 ${size}\n0000000000 65535 f \n${entries.join("")}`;
    const trailer = `trailer\n<< /Size ${size} /Root ${CATALOG} 0 R /Info ${INFORMATION} 0 R >>\nstartxref\n${this.written}\n%%EOF\n`;
    return new Blob([...objects, table, trailer]);
  }

  /** Appends `part` to the file. */
  private add(part: string | Blob): Blob {
    const blob = typeof part === "string" ? new Blob([part]) : part;
    this.written += blob.size;
    return blob;
  }

  /** Starts object `number` here, with `rest` after its opening line. */
  private object(number: number, rest: string): Blob {
    this.offsets[number] = this.written;
    return this.add(`${number} 0 obj\n${rest}`);
  }
}

/** The sizes a page is drawn in. */
const PAGE_SIZES = [PORTRAIT, LANDSCAPE];
/** An image object's opening line and dictionary, at most: its palette and numbers take about 300 bytes. */
const IMAGE_HEAD_BYTES = 512;
/** Hex-encoded metadata, including up to 20 field IDs of 40 characters and the fixed export fields. */
const SUBJECT_BYTES = 4096;
/** Reads the writer's text parts, which are ASCII; any other byte reads as a character no part has. */
const latin1 = new TextDecoder("latin1");

/** A file this writer did not write. Pages explain `code` as `error.list-foreign`. */
class ForeignFile extends Error {
  readonly code = "list-foreign";
  constructor() {
    super("list-foreign");
  }
}

/** What `readRasterPdf` throws when the file is not one this writer wrote. */
const notOurs = () => new ForeignFile();

/** The bytes of `source` as they arrive, looked at ahead as far as asked, then read. */
function readAhead(source: AsyncIterable<Uint8Array>) {
  const pieces = source[Symbol.asyncIterator]();
  let held: Uint8Array = new Uint8Array();
  let ended = false;
  return {
    /** The next `count` bytes, still unread: fewer where the file ends first. */
    async ahead(count: number): Promise<Uint8Array> {
      while (held.length < count && !ended) {
        const piece = await pieces.next();
        if (piece.done) ended = true;
        else held = concatBytes(held, piece.value);
      }
      return held.subarray(0, count);
    },
    /** Reads the next bytes when they are exactly `expected`'s, and answers them. */
    async next(expected: Blob): Promise<Uint8Array> {
      const bytes = new Uint8Array(await expected.arrayBuffer());
      if (!bytesEqual(await this.ahead(bytes.length), bytes)) throw notOurs();
      held = held.subarray(bytes.length);
      return bytes;
    },
    async close(): Promise<void> {
      if (!ended) await pieces.return?.();
    },
  };
}

/** Whether `deflated` is one whole deflate stream of exactly `size` bytes, counted as it inflates and never held. */
async function inflatesTo(deflated: Uint8Array, size: number, signal?: AbortSignal): Promise<boolean> {
  const inflated = new Blob([deflated as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"), signal && { signal });
  const reader = inflated.getReader();
  let total = 0;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      total += read.value.length;
      // A small image that inflates without end stops at its first byte too many.
      if (total > size) return false;
    }
  } catch {
    // Damaged, cut short, or followed by other bytes.
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return total === size;
}

/** The text a subject's hex string holds in `ending` (UTF-16 code units, lowercase hex), or none. */
function subjectOf(ending: Uint8Array): string {
  const hex = /\/Subject <FEFF((?:[0-9a-f]{4})*)>/.exec(latin1.decode(ending))?.[1] ?? "";
  return hex.replace(/.{4}/g, (unit) => String.fromCharCode(Number.parseInt(unit, 16)));
}

/**
 * Reads back, from its bytes as they arrive, a PDF this writer wrote: each page's bytes are released only once they
 * are exactly what the writer writes for the page's image, and the ending once it is the whole rest of the file. Only
 * an image's size (a drawn page's, upright or turned), its compressed pixels (one deflate stream of exactly its
 * pixels' bytes) and the information's subject may vary. Throws at the first thing that differs, releasing none of it.
 */
export async function* readRasterPdf(
  file: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const input = readAhead(file);
  const written = new RasterPdf();
  try {
    for (;;) {
      const head = latin1.decode(await input.ahead(IMAGE_HEAD_BYTES));
      if (head.startsWith(`${PAGE_TREE} 0 obj\n`)) break;
      const image = /\/Width (\d+) \/Height (\d+) [^]*?\/Length (\d+) >>\nstream\n/.exec(head);
      if (!image) throw notOurs();
      const [width, height, length] = image.slice(1).map(Number) as [number, number, number];
      const pixelBytes = Math.ceil(width / 2) * height;
      // A compressed image longer than its pixels is refused: what a page holds before it passes stays bounded.
      if (!PAGE_SIZES.some((size) => size.width === width && size.height === height) || length > pixelBytes)
        throw notOurs();
      const start = image.index + image[0].length;
      const pixels = (await input.ahead(start + length)).subarray(start);
      if (pixels.length !== length || !(await inflatesTo(pixels, pixelBytes, signal))) {
        signal?.throwIfAborted();
        throw notOurs();
      }
      yield await input.next(written.page(width, height, new Blob([pixels as Uint8Array<ArrayBuffer>])));
    }
    const limit = written.endingLimit;
    const tail = await input.ahead(limit + 1);
    if (tail.length > limit) throw notOurs();
    const ending = new Uint8Array(await written.ending(subjectOf(tail)).arrayBuffer());
    if (!bytesEqual(tail, ending)) throw notOurs();
    yield ending;
  } finally {
    await input.close();
  }
}
