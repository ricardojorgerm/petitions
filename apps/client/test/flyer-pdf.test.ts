// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { BRAND } from "@petitions/core/brand";
import { flyerFontFiles, flyerPdf, type FlyerFontFiles, type FlyerSpec } from "../src/views/flyer-pdf.ts";
import { readTrueType, trueTypeKit } from "../src/views/truetype.ts";
import { qrCode } from "../src/lib/sharing/assets.ts";

const isv = JSON.parse(readFileSync(new URL("../../../locales/isv.json", import.meta.url), "utf8")) as Record<
  string,
  string
>;
const files = Object.fromEntries(
  Object.entries(flyerFontFiles({})).map(([face, path]) => [
    face,
    new Uint8Array(readFileSync(new URL(`../../../apps/server${path}`, import.meta.url))),
  ]),
) as unknown as FlyerFontFiles;

const address = "peticije.example/cistota-rek";
const qr = qrCode(`https://${address}`);
const spec: FlyerSpec = {
  siteName: "Peticije",
  headline: isv["share.flyerHeadline"]!,
  title: "Za čistě řeky: žádný łoś, ő — Skačati letak 🌊",
  summary: "Žiadame, aby město očistilo břehy.",
  author: "od Łucja Dvořák",
  authorName: "Łucja Dvořák",
  deadline: "Podpišite do 4. januara 2027",
  scan: isv["share.flyerScan"]!,
  free: isv["share.flyerFree"]!,
  address,
  lang: "isv",
  modules: Array.from({ length: qr.getModuleCount() }, (_, row) =>
    Array.from({ length: qr.getModuleCount() }, (_, col) => qr.isDark(row, col)),
  ),
  brand: {},
};

/** Every stream in the file, inflated where it is compressed. */
function streams(bytes: Uint8Array): string[] {
  const buffer = Buffer.from(bytes);
  const found: string[] = [];
  for (let at = buffer.indexOf("stream"); at >= 0; at = buffer.indexOf("stream", at + 6)) {
    const start = at + (buffer[at + 6] === 13 ? 8 : 7);
    const end = buffer.indexOf("endstream", start);
    if (end < 0) break;
    try {
      found.push(inflateSync(buffer.subarray(start, end)).toString("latin1"));
    } catch {
      found.push(buffer.subarray(start, end).toString("latin1"));
    }
    at = end;
  }
  return found;
}

describe("the A5 flyer", () => {
  it("prints an Interslavic headline and a title in Latin Extended letters in the site's own fonts", async () => {
    const bytes = await flyerPdf(spec, { files, fontkit: trueTypeKit });
    const raw = Buffer.from(bytes).toString("latin1");
    expect(raw.startsWith("%PDF-")).toBe(true);
    const document = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(document.getPageCount()).toBe(1);
    expect(document.getTitle()).toBe(`${isv["share.flyerHeadline"]}: Za čistě řeky: žádný łoś, ő — Skačati letak`);
    expect(raw).toMatch(/\/Lang \(isv\)/);
    // The three faces, embedded as subsets (not the standard fonts), with fixed names: the same flyer comes out
    // the same.
    expect(raw.match(/\/FontFile2/g)).toHaveLength(3);
    expect(raw).toContain("/PETSRG+PublicSans-Regular");
    expect(raw).toContain("/PETSBD+PublicSans-Bold");
    expect(raw).toContain("/PETSWM+LibreCaslonText-Bold");
    expect(raw).not.toMatch(/\/BaseFont\s*\/(Helvetica|Times)/);
    // Selectable text: every letter maps back to its character, the Latin Extended ones included.
    const toUnicode = streams(bytes)
      .filter((stream) => stream.includes("beginbfrange") || stream.includes("beginbfchar"))
      .join("\n");
    for (const letter of "čěžłőřŠ")
      expect(toUnicode.toUpperCase(), letter).toContain(
        `<${letter.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
      );
    // The subsets hold only the glyphs in use (each whole face is 30 to 75 kB).
    expect(bytes.length).toBeLessThan(40_000);
    // As before: no creation date or producer, no object streams.
    expect(raw).not.toMatch(/\/CreationDate|\/ModDate|\/Producer|\/Creator|\/ObjStm/);
    expect(Buffer.from(await flyerPdf(spec, { files, fontkit: trueTypeKit })).equals(Buffer.from(bytes))).toBe(true);
  });

  it("prints the operator's logo and sets the site's name in the operator's font", async () => {
    const logo = new Uint8Array(readFileSync(new URL("../../../apps/server/static/favicon-32.png", import.meta.url)));
    const brand = { logo: { src: "/logo.png", aspect: 2 }, nameFont: { src: "/name-font.ttf", family: "Public Sans" } };
    const bytes = await flyerPdf(
      { ...spec, brand },
      { files: { ...files, wordmark: files.bold }, fontkit: trueTypeKit },
      { logo },
    );
    const raw = Buffer.from(bytes).toString("latin1");
    expect(raw).toMatch(/\/Subtype\s*\/Image/);
    expect(raw).toContain("/PETSWM+NameFont");
    expect(raw).not.toContain("LibreCaslon");
    // The logo, 64 by 32 points (twice as wide as high), at the band's left margin.
    expect(streams(bytes).join("\n")).toMatch(/1 0 0 1 34 545.28 cm\s+1 0 0 1 0 0 cm\s+64 0 0 32 0 0 cm/);
  });

  it("prints the name's image in place of the typed name, and the strip along the foot, a line clear of the words", async () => {
    const png = new Uint8Array(readFileSync(new URL("../../../apps/server/static/favicon-32.png", import.meta.url)));
    const drawn = async (brand: FlyerSpec["brand"], images: Parameters<typeof flyerPdf>[2]) =>
      streams(await flyerPdf({ ...spec, brand }, { files, fontkit: trueTypeKit }, images)).join("\n");
    const named = await drawn({ nameImage: { src: "/name.png", aspect: 3 } }, { nameImage: png });
    // In the band, 12 points after the mark and as tall as it; and at the right margin of the foot band.
    expect(named).toMatch(/1 0 0 1 78 545.28 cm\s+1 0 0 1 0 0 cm\s+96 0 0 32 0 0 cm/);
    expect(named.match(/\/Image-?\d+ Do/g)).toHaveLength(2);
    const plain = await drawn({}, {});
    expect(plain).not.toMatch(/\/Image-?\d+ Do/);
    // The bands are dark: the image for dark surfaces is the one printed there, where the site has it.
    const pale = new Uint8Array(readFileSync(new URL("../../../apps/server/static/favicon-16.png", import.meta.url)));
    const both = { nameImage: { src: "/name.png", aspect: 3 }, nameImageDark: { src: "/name-dark.png", aspect: 5 } };
    expect(await drawn(both, { nameImage: png, nameImageDark: pale })).toMatch(/160 0 0 32 0 0 cm/);
    // The strip is as wide as the page (aspect 8: 52.44 points high) and lies on the page's lower edge.
    const short = { ...spec, title: "Za čistě řeky", summary: "" };
    const strip = { brand: { footerImage: { src: "/footer.png", aspect: 8 } } };
    const page = async (flyer: FlyerSpec) =>
      streams(await flyerPdf(flyer, { files, fontkit: trueTypeKit }, { footerImage: png })).join("\n");
    const stripped = await page({ ...short, ...strip });
    expect(stripped).toMatch(/1 0 0 1 0 0 cm\s+1 0 0 1 0 0 cm\s+419.53 0 0 52.44\d* 0 0 cm/);
    // It takes the foot band's place: every word is a line clear of it, and no band is filled under it.
    const words = (stream: string) =>
      [...stream.matchAll(/1 0 0 1 [\d.]+ ([\d.]+) Tm/g)].map((match) => Number(match[1]));
    expect(Math.min(...words(stripped))).toBeGreaterThanOrEqual(52.44 + 16);
    expect(Math.min(...words(await page(short)))).toBeLessThan(34);
    // A taller strip that fits only without the summary takes its line: that page has neither it nor the band's two.
    const tall = { brand: { footerImage: { src: "/footer.png", aspect: 6.4 } } };
    const yielded = await page({ ...spec, ...tall });
    expect(yielded).toMatch(/\/Image-?\d+ Do/);
    expect(words(yielded)).toHaveLength(words(await page(spec)).length - 3);
    // A page too full for the strip at the smallest code keeps the band.
    const full = { ...spec, title: `${spec.title} i jošče něčto` };
    const kept = await page({ ...full, ...strip });
    expect(kept).not.toMatch(/\/Image-?\d+ Do/);
    expect(words(kept)).toEqual(words(await page(full)));
  });

  it("sets the words in the operator's text font", async () => {
    const brand = {
      textFont: { family: "Sans Texto", regular: "/text-font.ttf", bold: "/text-font-bold.ttf", title: "" },
    };
    expect(flyerFontFiles(brand)).toMatchObject({ regular: "/text-font.ttf", bold: "/text-font-bold.ttf" });
    const raw = Buffer.from(await flyerPdf({ ...spec, brand }, { files, fontkit: trueTypeKit })).toString("latin1");
    expect(raw).toContain("/PETSRG+TextFont-Regular");
    expect(raw).toContain("/PETSBD+TextFont-Bold");
    expect(raw).not.toContain("PublicSans");
  });

  it("prints its bands and headline in the site's own accent", async () => {
    const colours = { ...BRAND, light: { ...BRAND.light, accent: "#ff0000" } };
    const fills = async (brand: FlyerSpec["brand"]) =>
      streams(await flyerPdf({ ...spec, brand })).filter((stream) => /^1 0 0 rg$/m.test(stream)).length;
    expect(await fills({ colours })).toBeGreaterThan(0);
    expect(await fills({})).toBe(0);
  });

  it("prints its bands in the flyer's tone, the name in the tone's text colour and the deadline in its highlight", async () => {
    const flyer = { background: "#ff0000", ink: "#00ff00", dark: false, highlight: "#0000ff", paper: false };
    const drawn = async (brand: FlyerSpec["brand"]) => streams(await flyerPdf({ ...spec, brand })).join("\n");
    const toned = await drawn({ flyer });
    for (const colour of ["1 0 0 rg", "0 1 0 rg", "0 0 1 rg"]) expect(toned, colour).toContain(colour);
    // The headline stays in the accent, on the paper.
    const accent = /^([\d.]+ [\d.]+ [\d.]+) rg$/m.exec(await drawn({}))![1]!;
    expect(toned).toContain(`${accent} rg`);
    for (const colour of ["1 0 0 rg", "0 1 0 rg", "0 0 1 rg"]) expect(await drawn({}), colour).not.toContain(colour);
  });

  it("on paper of its tone, fills the page, leaves out the band and sets every word in the tone's colours", async () => {
    const tone = { background: "#ff0000", ink: "#00ff00", dark: false, highlight: "#0000ff" };
    const drawn = async (paper: boolean) =>
      streams(await flyerPdf({ ...spec, brand: { flyer: { ...tone, paper } } })).join("\n");
    const [banded, whole] = [await drawn(false), await drawn(true)];
    // One fill as large as the page (A5), where the bands were 68 and 34 points high.
    const fills = (page: string) => [...page.matchAll(/^0 0 m\n0 ([\d.]+) l\n419\.53/gm)].map((fill) => fill[1]);
    expect(fills(banded)).toEqual(["68", "34"]);
    expect(fills(whole)).toContain("595.28");
    expect(fills(whole)).not.toContain("68");
    // The built-in text colours give way to the tone's; the code keeps white under it.
    const ink = "0.10588235294117647 0.13333333333333333 0.15294117647058825 rg";
    expect(banded).toContain(ink);
    expect(whole).not.toContain(ink);
    expect(whole).toContain("1 1 1 rg");
    expect(banded).not.toContain("1 1 1 rg");
  });

  it("on paper of its tone, sets the summary clear of the title", async () => {
    const tone = { background: "#ff0000", ink: "#00ff00", dark: false, highlight: "#0000ff" };
    const short = { ...spec, title: "Za čistě řeky" };
    // Without the author, whose line is as small as the summary's.
    const hides = { count: false, deadline: false, author: true };
    const drawn = async (paper: boolean) =>
      streams(await flyerPdf({ ...short, brand: { flyer: { ...tone, paper }, hides } })).join("\n");
    // The baseline of the first text at a size.
    const baseline = (page: string, size: number) =>
      Number(new RegExp(` ${size} Tf\\n(?:.*\\n){0,3}?1 0 0 1 [\\d.]+ ([\\d.]+) Tm`).exec(page)![1]);
    const [banded, whole] = [await drawn(false), await drawn(true)];
    // The summary (11 points) is 6 points further under the title (26 points).
    const under = (page: string) => baseline(page, 26) - baseline(page, 11);
    expect(under(whole) - under(banded)).toBeCloseTo(6);
  });

  it("prints the strip for dark surfaces along the foot of a flyer in a dark tone", async () => {
    const png = new Uint8Array(readFileSync(new URL("../../../apps/server/static/favicon-32.png", import.meta.url)));
    const strips = {
      footerImage: { src: "/footer.png", aspect: 8 },
      footerImageDark: { src: "/night.png", aspect: 6 },
    };
    const short = { ...spec, title: "Za čistě řeky", summary: "" };
    const page = async (brand: FlyerSpec["brand"]) =>
      streams(
        await flyerPdf(
          { ...short, brand },
          { files, fontkit: trueTypeKit },
          { footerImage: png, footerImageDark: png },
        ),
      ).join("\n");
    const tone = { background: "#f2f7fc", ink: "#0d234b", dark: false, highlight: "#204789", paper: true };
    // As wide as the page: the dark strip (aspect 6) is 69.92 points high, the light one (aspect 8) 52.44.
    expect(await page(strips)).toMatch(/419.53 0 0 69.92\d* 0 0 cm/);
    expect(await page({ ...strips, flyer: tone })).toMatch(/419.53 0 0 52.44\d* 0 0 cm/);
    expect(await page({ footerImage: strips.footerImage })).toMatch(/419.53 0 0 52.44\d* 0 0 cm/);
  });

  it("leaves out the deadline and the author where the site hides them", async () => {
    const text = async (hides?: { count: boolean; deadline: boolean; author: boolean }) => {
      const document = await flyerPdf({ ...spec, brand: hides ? { hides } : {} });
      return streams(document).join("\n").match(/ Tj$/gm)!.length;
    };
    const all = await text();
    expect(await text({ count: true, deadline: false, author: false })).toBe(all);
    // The deadline is printed twice: under the headline and in the foot band.
    expect(await text({ count: false, deadline: true, author: false })).toBe(all - 2);
    expect(await text({ count: false, deadline: false, author: true })).toBe(all - 1);
  });

  it("sets the title in the site's heading weight and letter spacing, and no spacing without", async () => {
    const textFont = { family: "Sans", regular: "/r.ttf", bold: "/b.ttf", title: "" };
    const drawn = async (heading?: { weight: number; tracking: number }) =>
      streams(
        await flyerPdf(
          { ...spec, brand: { textFont: { ...textFont, ...(heading && { heading }) } } },
          { files, fontkit: trueTypeKit },
        ),
      ).join("\n");
    const plain = await drawn();
    expect(plain).not.toMatch(/ Tc$/m);
    // A title of 20 points, 0.05 em tighter, then no spacing for the words after it.
    const spaced = await drawn({ weight: 700, tracking: -0.05 });
    expect(spaced.match(/^(-?[\d.]+) Tc$/gm)).toEqual([expect.stringMatching(/^-[\d.]+ Tc$/), "0 Tc"]);
    // Under 600 the title is in the regular face (here the standard fonts, which the page names).
    // This title is set at 26 points.
    const title = async (weight: number) =>
      [
        ...streams(await flyerPdf({ ...spec, brand: { textFont: { ...textFont, heading: { weight, tracking: 0 } } } }))
          .join("\n")
          .matchAll(/^\/(.+)-\d+ 26 Tf$/gm),
      ].map((face) => face[1]);
    expect(new Set(await title(700))).toEqual(new Set(["Helvetica-Bold"]));
    expect(new Set(await title(400))).toEqual(new Set(["Helvetica"]));
  });

  it("without the font files, still prints the standard fonts with the letters they lack unaccented", async () => {
    const bytes = await flyerPdf(spec);
    const raw = Buffer.from(bytes).toString("latin1");
    expect(raw.startsWith("%PDF-")).toBe(true);
    expect(raw).toMatch(/\/BaseFont\s*\/Helvetica-Bold/);
    // WinAnsi has ž and á but not č, ě, ř, ł, ő: those are written as c, e, r, l, o, not dropped.
    const shown = streams(bytes)
      .flatMap((stream) => [...stream.matchAll(/<([0-9A-Fa-f]+)> Tj/g)])
      .map(([, hex]) => Buffer.from(hex!, "hex").toString("latin1"))
      .join(" ");
    for (const word of ["ciste", "reky:", "los,", "Skacati", "mesto", "ocistilo", "Lucja", "brehy"])
      expect(shown).toContain(word);
  });

  it("keeps a long address and a long author line inside the margins, the address whole", async () => {
    // Plain letters only, so the standard fonts' widths measure what was printed.
    const long = {
      ...spec,
      headline: "Sign this petition",
      title: "Rivers",
      summary: "We ask the town to clean the banks.",
      deadline: "Sign by 4 January 2027",
      scan: "Scan the code to sign",
      free: "Free, no app, about a minute.",
      address: `peticije.example/${"clean-rivers-for-every-town-".repeat(3).slice(0, 60)}`,
      author: `by ${"Lucja Dvorak-Novak ".repeat(6).trim()}`,
    };
    const bytes = await flyerPdf(long);
    const ruler = await PDFDocument.create();
    const fonts = {
      Helvetica: await ruler.embedFont(StandardFonts.Helvetica),
      "Helvetica-Bold": await ruler.embedFont(StandardFonts.HelveticaBold),
      "Times-Bold": await ruler.embedFont(StandardFonts.TimesRomanBold),
    };
    const lines = streams(bytes).flatMap((stream) => [
      ...stream.matchAll(/\/([A-Za-z-]+?)-\d+ ([\d.]+) Tf[^<]*?1 0 0 1 ([\d.]+) [\d.]+ Tm\s*<([0-9A-Fa-f]*)> Tj/g),
    ]);
    const printed: string[] = [];
    for (const [, font, size, x, hex] of lines) {
      // WinAnsi, read back: its one byte here outside Latin-1 is the ellipsis.
      const text = Buffer.from(hex!, "hex").toString("latin1").replace("\x85", "…");
      printed.push(text);
      const width = fonts[font as keyof typeof fonts].widthOfTextAtSize(text, Number(size));
      expect(Number(x), text).toBeGreaterThanOrEqual(34 - 0.01);
      expect(Number(x) + width, text).toBeLessThanOrEqual(419.53 - 34 + 0.01);
    }
    expect(printed.join("")).toContain(long.address);
  });
});

/** A font file's tables, by tag. */
function tables(bytes: Uint8Array): Map<string, DataView> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = new Map<string, DataView>();
  for (let index = 0; index < view.getUint16(4); index++) {
    const at = 12 + 16 * index;
    const tag = String.fromCharCode(...bytes.subarray(at, at + 4));
    found.set(tag, new DataView(bytes.buffer, bytes.byteOffset + view.getUint32(at + 8), view.getUint32(at + 12)));
  }
  return found;
}

describe("the TrueType reader", () => {
  it("writes a subset with the glyphs in use, the parts of composite letters, and their widths", async () => {
    const font = readTrueType(files.regular);
    const glyphs = font.layout("čěžłő ABC").glyphs;
    const subset = font.createSubset();
    const ids = glyphs.map((glyph) => subset.includeGlyph(glyph));
    const out = await new Promise<Uint8Array>((resolve, reject) => {
      let data: Uint8Array | undefined;
      subset
        .encodeStream()
        .on("data", (value?: never) => (data = value))
        .on("end", () => resolve(data!))
        .on("error", reject);
    });
    const written = tables(out);
    expect([...written.keys()].sort()).toEqual(
      ["cvt ", "fpgm", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "prep"].filter(
        (tag) => written.has(tag) || !["cvt ", "fpgm", "prep"].includes(tag),
      ),
    );
    // .notdef first, then each glyph in the order the text used it.
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Composite accented letters bring their base letter and accent along.
    const count = written.get("maxp")!.getUint16(4);
    expect(count).toBeGreaterThan(10);
    expect(written.get("hhea")!.getUint16(34)).toBe(count);
    glyphs.forEach((glyph, index) => expect(written.get("hmtx")!.getUint16(4 * ids[index]!)).toBe(glyph.advanceWidth));
    // The rebuilt file's checksums hold: the whole file sums to the magic number.
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let sum = 0;
    for (let at = 0; at < out.length; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });

  it("reads the same character set and metrics pdf-lib needs from each bundled face", () => {
    for (const face of Object.values(files)) {
      const font = readTrueType(face);
      for (const letter of "AaČčĚěŽžŁłŐőŘř…–€") expect(font.hasGlyphForCodePoint(letter.codePointAt(0)!)).toBe(true);
      expect([1000, 2000]).toContain(font.unitsPerEm);
      expect(font.ascent).toBeGreaterThan(0);
      expect(font.descent).toBeLessThan(0);
    }
  });
});
