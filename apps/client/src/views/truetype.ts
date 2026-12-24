// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The TrueType reader pdf-lib embeds the site's own fonts with, as subsets. Text is laid out one glyph per code
 * point, with no kerning or ligatures, so callers pass composed (NFC) text. Only `glyf` outlines are read.
 */
import type { PDFDocument } from "pdf-lib";

type Fontkit = Parameters<PDFDocument["registerFontkit"]>[0];

interface Glyph {
  id: number;
  advanceWidth: number;
  codePoints: number[];
}
interface Subset {
  cff: false;
  includeGlyph(glyph: Glyph): number;
  encodeStream(): Stream;
}
interface Stream {
  on(event: "data" | "end" | "error", handler: (value?: never) => void): Stream;
}

function tableDirectory(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (![0x00010000, 0x74727565].includes(view.getUint32(0))) throw new Error("not a TrueType font");
  const tables = new Map<string, Uint8Array>();
  for (let at = 12, left = view.getUint16(4); left > 0; at += 16, left--) {
    const tag = String.fromCharCode(...bytes.subarray(at, at + 4));
    const offset = view.getUint32(at + 8);
    tables.set(tag, bytes.subarray(offset, offset + view.getUint32(at + 12)));
  }
  return tables;
}
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Unicode code point to glyph, from the Windows Unicode `cmap` subtable (format 12, else format 4). */
function characterMap(cmap: Uint8Array): Map<number, number> {
  const view = viewOf(cmap);
  const records = Array.from({ length: view.getUint16(2) }, (_, i) => ({
    platform: view.getUint16(4 + 8 * i),
    encoding: view.getUint16(6 + 8 * i),
    offset: view.getUint32(8 + 8 * i),
  }));
  const pick =
    records.find((one) => one.platform === 3 && one.encoding === 10) ??
    records.find((one) => (one.platform === 3 && one.encoding === 1) || one.platform === 0);
  if (!pick) throw new Error("no Unicode character map");
  const at = pick.offset;
  const map = new Map<number, number>();
  const format = view.getUint16(at);
  if (format === 12) {
    for (let group = 0, count = view.getUint32(at + 12); group < count; group++) {
      const [start, end, glyph] = [0, 4, 8].map((field) => view.getUint32(at + 16 + 12 * group + field));
      for (let code = start!; code <= end!; code++) map.set(code, glyph! + code - start!);
    }
  } else if (format === 4) {
    const segments = view.getUint16(at + 6) / 2;
    const ends = at + 14;
    const starts = ends + 2 * segments + 2;
    const deltas = starts + 2 * segments;
    const ranges = deltas + 2 * segments;
    for (let segment = 0; segment < segments; segment++) {
      const start = view.getUint16(starts + 2 * segment);
      const end = view.getUint16(ends + 2 * segment);
      const delta = view.getUint16(deltas + 2 * segment);
      const range = view.getUint16(ranges + 2 * segment);
      for (let code = start; code <= end && code !== 0xffff; code++) {
        let glyph = range === 0 ? code : view.getUint16(ranges + 2 * segment + range + 2 * (code - start));
        if (range !== 0 && glyph === 0) continue;
        glyph = (glyph + delta) & 0xffff;
        if (glyph !== 0) map.set(code, glyph);
      }
    }
  } else throw new Error(`character map format ${format}`);
  return map;
}

/** The OpenType checksum: the sum of the big-endian 32-bit words, the last one padded with zeros. */
function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let at = 0; at < bytes.length; at += 4)
    sum =
      (sum +
        (((bytes[at] ?? 0) << 24) |
          ((bytes[at + 1] ?? 0) << 16) |
          ((bytes[at + 2] ?? 0) << 8) |
          (bytes[at + 3] ?? 0))) >>>
      0;
  return sum;
}

/** A font file from named tables, in tag order, each padded to four bytes, with its checksums. */
function writeFont(tables: Map<string, Uint8Array>): Uint8Array {
  const tags = [...tables.keys()].sort();
  const header = 12 + 16 * tags.length;
  const padded = (length: number) => (length + 3) & ~3;
  const size = tags.reduce((total, tag) => total + padded(tables.get(tag)!.length), header);
  const out = new Uint8Array(size);
  const view = viewOf(out);
  const power = 2 ** Math.floor(Math.log2(tags.length));
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tags.length);
  view.setUint16(6, power * 16);
  view.setUint16(8, Math.log2(power));
  view.setUint16(10, tags.length * 16 - power * 16);
  let offset = header;
  let headAt = 0;
  tags.forEach((tag, index) => {
    const data = tables.get(tag)!;
    const record = 12 + 16 * index;
    for (let i = 0; i < 4; i++) out[record + i] = tag.charCodeAt(i);
    out.set(data, offset);
    view.setUint32(record + 4, checksum(out.subarray(offset, offset + padded(data.length))));
    view.setUint32(record + 8, offset);
    view.setUint32(record + 12, data.length);
    if (tag === "head") headAt = offset;
    offset += padded(data.length);
  });
  view.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function readFont(bytes: Uint8Array) {
  const tables = tableDirectory(bytes);
  const table = (tag: string) => {
    const found = tables.get(tag);
    if (!found) throw new Error(`no ${tag} table`);
    return found;
  };
  const head = viewOf(table("head"));
  const hhea = viewOf(table("hhea"));
  const hmtx = viewOf(table("hmtx"));
  const post = viewOf(table("post"));
  const os2 = tables.has("OS/2") ? viewOf(table("OS/2")) : undefined;
  const glyf = table("glyf");
  const glyphCount = viewOf(table("maxp")).getUint16(4);
  const longOffsets = head.getInt16(50) === 1;
  const loca = viewOf(table("loca"));
  const offsetOf = (id: number) => (longOffsets ? loca.getUint32(4 * id) : loca.getUint16(2 * id) * 2);
  const outline = (id: number) => glyf.subarray(offsetOf(id), offsetOf(id + 1));
  const metrics = hhea.getUint16(34);
  const advance = (id: number) => hmtx.getUint16(4 * Math.min(id, metrics - 1));
  const bearing = (id: number) =>
    id < metrics ? hmtx.getInt16(4 * id + 2) : hmtx.getInt16(4 * metrics + 2 * (id - metrics));
  const cmap = characterMap(table("cmap"));
  const hasOs2Heights = !!os2 && os2.getUint16(0) >= 2 && os2.byteLength >= 90;

  /** The subset: glyph 0 (.notdef) first, then each glyph in the order the text first used it. */
  function createSubset(): Subset {
    const originalGlyphIds = [0];
    const subsetIdByOriginalId = new Map([[0, 0]]);
    const include = (id: number) => {
      let at = subsetIdByOriginalId.get(id);
      if (at === undefined) {
        at = originalGlyphIds.length;
        originalGlyphIds.push(id);
        subsetIdByOriginalId.set(id, at);
      }
      return at;
    };
    const encode = () => {
      const outlines: Uint8Array[] = [];
      // Grows as composite glyphs add the glyphs they are built from.
      for (let at = 0; at < originalGlyphIds.length; at++) {
        const data = outline(originalGlyphIds[at]!).slice();
        const view = viewOf(data);
        if (data.length >= 10 && view.getInt16(0) < 0) {
          // A composite: point each component at its place in the subset.
          for (let pos = 10, flags = 0x20; flags & 0x20;) {
            flags = view.getUint16(pos);
            view.setUint16(pos + 2, include(view.getUint16(pos + 2)));
            pos += 4 + (flags & 0x0001 ? 4 : 2) + (flags & 0x0008 ? 2 : flags & 0x0040 ? 4 : flags & 0x0080 ? 8 : 0);
          }
        }
        outlines.push(data);
      }
      const count = originalGlyphIds.length;
      const padded = outlines.map((data) => (data.length + 3) & ~3);
      const newGlyf = new Uint8Array(padded.reduce((sum, length) => sum + length, 0));
      const newLoca = viewOf(new Uint8Array(4 * (count + 1)));
      const newHmtx = viewOf(new Uint8Array(4 * count));
      let offset = 0;
      outlines.forEach((data, at) => {
        newGlyf.set(data, offset);
        newLoca.setUint32(4 * at, offset);
        newHmtx.setUint16(4 * at, advance(originalGlyphIds[at]!));
        newHmtx.setInt16(4 * at + 2, bearing(originalGlyphIds[at]!));
        offset += padded[at]!;
      });
      newLoca.setUint32(4 * count, offset);
      const newHead = table("head").slice();
      viewOf(newHead).setUint32(8, 0);
      viewOf(newHead).setInt16(50, 1);
      const newHhea = table("hhea").slice();
      viewOf(newHhea).setUint16(34, count);
      const newMaxp = table("maxp").slice();
      viewOf(newMaxp).setUint16(4, count);
      const out = new Map<string, Uint8Array>([
        ["head", newHead],
        ["hhea", newHhea],
        ["maxp", newMaxp],
        ["hmtx", new Uint8Array(newHmtx.buffer)],
        ["loca", new Uint8Array(newLoca.buffer)],
        ["glyf", newGlyf],
      ]);
      for (const tag of ["cvt ", "fpgm", "prep"]) if (tables.has(tag)) out.set(tag, table(tag));
      return writeFont(out);
    };
    return {
      cff: false,
      includeGlyph: (glyph) => include(glyph.id),
      encodeStream() {
        const handlers: Partial<Record<"data" | "end" | "error", (value?: unknown) => void>> = {};
        const stream: Stream = {
          on(event, handler) {
            handlers[event] = handler as (value?: unknown) => void;
            return stream;
          },
        };
        queueMicrotask(() => {
          try {
            handlers.data?.(encode());
            handlers.end?.();
          } catch (error) {
            handlers.error?.(error);
          }
        });
        return stream;
      },
    };
  }

  const ascent = hhea.getInt16(4);
  return {
    postscriptName: null,
    unitsPerEm: head.getUint16(18),
    bbox: { minX: head.getInt16(36), minY: head.getInt16(38), maxX: head.getInt16(40), maxY: head.getInt16(42) },
    ascent,
    descent: hhea.getInt16(6),
    capHeight: hasOs2Heights ? os2.getInt16(88) : ascent,
    xHeight: hasOs2Heights ? os2.getInt16(86) : 0,
    italicAngle: post.getInt32(4) / 65536,
    "OS/2": { sFamilyClass: os2 ? os2.getInt16(30) : 0 },
    post: { isFixedPitch: post.getUint32(12) !== 0 },
    head: { macStyle: { italic: (head.getUint16(44) & 2) !== 0 } },
    characterSet: [...cmap.keys()],
    numGlyphs: glyphCount,
    hasGlyphForCodePoint: (code: number) => cmap.has(code),
    glyphForCodePoint: (code: number): Glyph => {
      const id = cmap.get(code) ?? 0;
      return { id, advanceWidth: advance(id), codePoints: [code] };
    },
    layout(text: string): { glyphs: Glyph[] } {
      return {
        glyphs: Array.from(text, (char) => {
          const code = char.codePointAt(0)!;
          const id = cmap.get(code) ?? 0;
          return { id, advanceWidth: advance(id), codePoints: [code] };
        }),
      };
    },
    createSubset,
  };
}

/** Pass to `PDFDocument.registerFontkit`; reads TrueType (`glyf`) fonts only. */
export const trueTypeKit = { create: readFont } as unknown as Fontkit;
/** The reader itself, for tests. */
export { readFont as readTrueType };
