// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream } from "pdf-lib";
import { concatBytes } from "@petitions/crypto";
import { LANDSCAPE, PAPER_PALETTE, PORTRAIT } from "../src/delivery/paper.ts";
import {
  deflatedIndexes,
  RasterPdf,
  readRasterPdf,
  type PagePixels,
  type RasterPdfMetadata,
} from "../src/delivery/raster-pdf.ts";

const metadata: RasterPdfMetadata = {
  petitionId: "public-petition",
  versionHash: "a".repeat(64),
  exportNo: 2,
  day: "2026-10-28",
  fieldIds: ["fullName"],
};

const PALETTE = PAPER_PALETTE.map((hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)));
const distance = (one: number[], other: number[]) =>
  one.reduce((sum, channel, index) => sum + (channel - other[index]!) ** 2, 0);

/** A page of opaque pixels, each colour from its place, so a page's bytes are its own. */
function drawn(width: number, height: number, colourAt: (pixel: number) => number[]): PagePixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) data.set([...colourAt(pixel), 255], pixel * 4);
  return { data, width, height };
}
const inPalette = (seed: number) => (pixel: number) => PALETTE[(pixel * seed) % PALETTE.length]!;
const anyColour = (seed: number) => (pixel: number) => [0, 1, 2].map((channel) => (pixel * seed + channel * 89) % 256);

async function written(pages: PagePixels[]): Promise<Uint8Array> {
  const pdf = new RasterPdf();
  const parts: Blob[] = [];
  for (const page of pages) parts.push(pdf.page(page.width, page.height, await deflatedIndexes(page)));
  parts.push(pdf.finish(metadata));
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

/** Each page's image as a reader shows it: every pixel's colour, through the image's own palette. */
function shown(document: PDFDocument): { width: number; height: number; colours: number[][] }[] {
  return document.getPages().map((page) => {
    const images = page.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    const image = document.context.lookup(images.get(images.keys()[0]!)) as PDFRawStream;
    const number = (key: string) => Number(image.dict.get(PDFName.of(key))!.toString());
    const [width, height] = [number("Width"), number("Height")];
    expect(number("BitsPerComponent")).toBe(4);
    const space = image.dict.lookup(PDFName.of("ColorSpace"), PDFArray);
    expect(space.asArray().slice(0, 2).map(String)).toEqual(["/Indexed", "/DeviceRGB"]);
    const lookup = space.lookup(3, PDFHexString).asBytes();
    const indexes = inflateSync(image.contents);
    const rowBytes = Math.ceil(width / 2);
    expect(indexes.length).toBe(rowBytes * height);
    const colours = Array.from({ length: width * height }, (_, pixel) => {
      const byte = indexes[Math.floor(pixel / width) * rowBytes + Math.floor((pixel % width) / 2)]!;
      const index = (pixel % width) % 2 ? byte & 15 : byte >> 4;
      return [...lookup.subarray(index * 3, index * 3 + 3)];
    });
    return { width, height, colours };
  });
}

const colours = (page: PagePixels) =>
  Array.from({ length: page.width * page.height }, (_, pixel) => [...page.data.subarray(pixel * 4, pixel * 4 + 3)]);

it("writes each drawn page as one A4 page, upright or landscape, whose image keeps every colour of the list's palette exactly", async () => {
  const pages = [drawn(41, 57, inPalette(3)), drawn(57, 40, inPalette(7)), drawn(41, 57, inPalette(11))];
  const document = await PDFDocument.load(await written(pages), { updateMetadata: false });
  expect(document.getPageCount()).toBe(3);
  expect(document.getPages().map((page) => page.getSize())).toEqual([
    { width: 595.28, height: 841.89 },
    { width: 841.89, height: 595.28 },
    { width: 595.28, height: 841.89 },
  ]);
  expect(shown(document)).toEqual(
    pages.map((page) => ({ width: page.width, height: page.height, colours: colours(page) })),
  );
  for (const page of document.getPages()) expect(page.node.Resources()!.lookup(PDFName.of("Font"))).toBeUndefined();
  expect(JSON.parse(document.getSubject()!)).toEqual({
    format: "petitions/raster-export/v1",
    ...metadata,
    pageCount: 3,
  });
  expect(document.getAuthor()).toBeUndefined();
  expect(document.getCreationDate()).toBeUndefined();
});

it("shows any other colour as the nearest colour of the list's palette", async () => {
  const pages = [drawn(33, 47, anyColour(5)), drawn(47, 33, anyColour(13))];
  const document = await PDFDocument.load(await written(pages), { updateMetadata: false });
  shown(document).forEach((page, index) => {
    const drawnColours = colours(pages[index]!);
    page.colours.forEach((colour, pixel) => {
      const nearest = Math.min(...PALETTE.map((entry) => distance(entry, drawnColours[pixel]!)));
      expect(distance(colour, drawnColours[pixel]!)).toBe(nearest);
    });
  });
});

it("points its cross-reference table at every object, so a reader finds each page without repairing the file", async () => {
  const bytes = Buffer.from(await written([drawn(20, 28, inPalette(5)), drawn(28, 20, inPalette(9))]));
  const text = bytes.toString("latin1");
  const table = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
  const [, first, count] = /^xref\n(\d+) (\d+)\n/.exec(text.slice(table))!;
  const entries = text
    .slice(table)
    .split("\n")
    .slice(3, 2 + Number(count));
  expect(Number(first)).toBe(0);
  entries.forEach((entry, index) => {
    const offset = Number(entry.slice(0, 10));
    expect(text.slice(offset).startsWith(`${index + 1} 0 obj\n`), entry).toBe(true);
  });
});

describe("reading back a list's PDF", () => {
  /** A full drawn page: paper, with a band of ink whose place is the page's own. */
  function sheet(width: number, height: number, band: number): PagePixels {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let row = band; row < band + 40; row++)
      for (let column = 100; column < width - 100; column++) data.set(PALETTE[7]!, (row * width + column) * 4);
    return { data, width, height };
  }
  const pages = [sheet(PORTRAIT.width, PORTRAIT.height, 300), sheet(LANDSCAPE.width, LANDSCAPE.height, 900)];
  const original = written(pages);

  async function* arriving(bytes: Uint8Array, pieceBytes = 65_536, pulled?: { bytes: number }) {
    for (let start = 0; start < bytes.length; start += pieceBytes) {
      if (pulled) pulled.bytes = Math.min(bytes.length, start + pieceBytes);
      yield bytes.subarray(start, start + pieceBytes);
    }
  }

  /** What the reader released before it ended, and how it ended. */
  async function read(bytes: Uint8Array) {
    const released: Uint8Array[] = [];
    try {
      for await (const piece of readRasterPdf(arriving(bytes))) released.push(piece);
      return { released: concatBytes(...released), error: undefined };
    } catch (error) {
      return { released: concatBytes(...released), error };
    }
  }

  /** `bytes` with the first `from` (read as Latin-1 text) replaced by `to`. */
  const changed = (bytes: Uint8Array, from: string | RegExp, to: string) => {
    const text = Buffer.from(bytes).toString("latin1");
    const result = text.replace(from, to);
    expect(result).not.toBe(text);
    return new Uint8Array(Buffer.from(result, "latin1"));
  };

  it("gives back the list byte for byte, releasing each page as soon as it passes", async () => {
    const bytes = await original;
    const pulled = { bytes: 0 };
    const released: Uint8Array[] = [];
    let pulledAtFirst = 0;
    for await (const piece of readRasterPdf(arriving(bytes, 1_000, pulled))) {
      pulledAtFirst ||= pulled.bytes;
      released.push(piece);
    }
    expect(concatBytes(...released)).toEqual(bytes);
    expect(pulledAtFirst).toBeLessThan(bytes.length);
  });

  it("rejects an oversized ending without reading the rest of the source", async () => {
    const bytes = await original;
    const padded = concatBytes(bytes, new Uint8Array(100_000));
    const pulled = { bytes: 0 };
    const reader = readRasterPdf(arriving(padded, 1_000, pulled));
    await expect(reader.next()).resolves.toMatchObject({ done: false });
    await expect(reader.next()).resolves.toMatchObject({ done: false });
    await expect(reader.next()).rejects.toMatchObject({ code: "list-foreign" });
    expect(pulled.bytes).toBeLessThan(padded.length);
  });

  it("releases the source when the consumer stops after the first page", async () => {
    const bytes = await original;
    let closed = false;
    async function* source() {
      try {
        yield* arriving(bytes, 1_000);
      } finally {
        closed = true;
      }
    }
    for await (const _page of readRasterPdf(source())) break;
    expect(closed).toBe(true);
  });

  it("refuses anything the writer does not write, and releases no byte it has not checked", async () => {
    const bytes = await original;
    const text = Buffer.from(bytes).toString("latin1");
    const firstLength = Number(/\/Length (\d+) >>\nstream\n/.exec(text)![1]);
    const firstData = text.indexOf("stream\n") + "stream\n".length;
    const withExtraImageByte = new Uint8Array(
      Buffer.from(
        `${text.slice(0, firstData + firstLength)}\0${text.slice(firstData + firstLength)}`.replace(
          `/Length ${firstLength} >>`,
          `/Length ${firstLength + 1} >>`,
        ),
        "latin1",
      ),
    );
    const otherSize = await written([sheet(PORTRAIT.width, PORTRAIT.height - 1, 300)]);
    const tampered = {
      attachment: changed(bytes, "/Type /Catalog", "/Type /Catalog /Names << /EmbeddedFiles 99 0 R >>"),
      script: changed(bytes, "/Type /Catalog", "/Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >>"),
      "page key": changed(bytes, "/Type /Page /Parent", "/Type /Page /Annots [] /Parent"),
      "extra object": changed(bytes, /\n(?=7 0 obj\n)/, "\n99 0 obj\n<< >>\nendobj\n"),
      drawing: changed(bytes, "/Page Do Q", "/Page Do Q Q"),
      palette: changed(bytes, PAPER_PALETTE[1]!.slice(1), "f6f8fb"),
      "appended update": concatBytes(bytes, new TextEncoder().encode("1 0 obj\n<< >>\nendobj\n%%EOF\n")),
      "byte after the end": concatBytes(bytes, new Uint8Array([10])),
      "byte inside an image": withExtraImageByte,
      "image of another size": otherSize,
    };
    for (const [name, file] of Object.entries(tampered)) {
      const { released, error } = await read(file);
      expect(error, name).toMatchObject({ code: "list-foreign" });
      // Only whole pages that were the writer's own came out before the change.
      const firstDifference = file.findIndex((byte, index) => byte !== bytes[index]);
      expect(released.length, name).toBeLessThanOrEqual(firstDifference === -1 ? bytes.length : firstDifference);
      expect(released, name).toEqual(file.subarray(0, released.length));
    }
  });
});
