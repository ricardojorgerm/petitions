// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Delivered lists are readable: real lists, opened and drawn by the worker's code, for forms from one field to the
 * most a petition may ask, in every language, read back from what was drawn on each page (delivery-reading.ts).
 * Text is measured with the shipped font's widths (other scripts: Chromium's per script), so the layout is checked
 * deterministically here; delivery-rendering.spec.ts checks the same pages with the real font and their pixels.
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { FieldDefinition } from "@petitions/core";
import { MAX_SIGNER_FIELDS } from "@petitions/core/field-model";
import { formatReferenceCode, randomBytes, toBase64Url, toHex } from "@petitions/crypto";
import { generateKeyPair } from "@petitions/crypto/open";
import { sealStatement } from "@petitions/core/statement";
import { layoutTable, drawTablePage } from "../src/delivery/draw.ts";
import { sealSignerRecord } from "../src/protocol/record.ts";
import { openRows, useProofCheck, type CanvasFactory } from "../src/workers/render-core.ts";
import {
  FIELDS,
  NAME_LIMIT,
  SIGNERS,
  WITHDRAWN,
  fieldsOf,
  labelOf,
  printedValue,
  type Signer,
} from "./delivery-corpus.ts";
import {
  labelKey,
  printsInFull,
  readList,
  recording,
  type DrawnPage,
  type PrintedRow,
  type ReadList,
} from "./delivery-reading.ts";
import { authorRow, drawnList, memberStatement, openRequest, stubProof } from "./statements.ts";

// Members' proofs are stubs here: real ones are verified in withdrawal-proof.test.ts.
useProofCheck(() => Promise.resolve(true));

/** Public Sans' advance widths at 26 px in Chromium, for the printable ASCII characters from the space on. */
const PUBLIC_SANS = [
  6.3, 6.5, 11.1, 15.7, 17.1, 23.5, 18.4, 6.4, 7.9, 8, 10.2, 14.4, 6.3, 9.8, 5.8, 9.1, 15.9, 10.6, 15.5, 16.4, 16.3,
  16.7, 16.2, 15.6, 16.8, 16.2, 5.9, 6.2, 14.2, 14.4, 14.2, 13.5, 21.6, 18.5, 17.4, 17.9, 18, 16.1, 15.4, 19.1, 19.9,
  7.4, 10.1, 17.7, 15, 23, 19.6, 19.1, 16.5, 19.4, 17.6, 17.4, 15.4, 18.2, 17.5, 24.8, 17.9, 15.8, 16.6, 7.9, 9.1, 7.9,
  12.3, 13.5, 5.7, 14.4, 15.5, 14.1, 15.5, 14.7, 10.3, 16.2, 15, 6.4, 6.8, 14.6, 7.9, 22.5, 15, 14.7, 15.5, 15.5, 10.2,
  13.2, 10.1, 15.1, 13.1, 20.3, 14.7, 13.9, 12.5, 8.5, 6.8, 8.6, 14.8,
];
/** Other scripts fall back to the system's fonts: Chromium's widths per script there, at 26 px. */
const ADVANCES: [RegExp, number][] = [
  [/[\p{M}\p{Cf}]/u, 0],
  [/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u, 26.3],
  [/[\p{Script=Arabic}\p{Script=Hebrew}]/u, 9.9],
  [/[\p{Script=Devanagari}\p{Script=Tamil}\p{Script=Thai}]/u, 9.6],
  [/\p{Script=Greek}/u, 14.6],
  [/\p{Script=Cyrillic}/u, 15],
  [/\p{Lu}/u, 18],
  [/\p{Nd}/u, 16],
  [/\s/u, 6.3],
  [/\p{Ll}/u, 15],
  [/./su, 9],
];
/** A letter with marks measures as its base letter, as Public Sans draws it. */
const advance = (character: string) => {
  const base = character.normalize("NFD")[0]!;
  const code = base.charCodeAt(0);
  if (code >= 32 && code < 32 + PUBLIC_SANS.length) return PUBLIC_SANS[code - 32]!;
  return ADVANCES.find(([pattern]) => pattern.test(character))![1];
};

/** The width of `text` in a CSS `font` such as "bold 26px …": the tables above, scaled, bold 3% wider. */
function measured(text: string, font: string): number {
  const size = Number(/(\d+)px/.exec(font)?.[1] ?? 26);
  const units = [...text].reduce((sum, character) => sum + advance(character), 0);
  return (units * size * (/\bbold\b/.test(font) ? 1.03 : 1)) / 26;
}

/** A canvas context for Node: measures with the table above and draws nothing. */
class MeasuredContext {
  font = "10px sans-serif";
  textAlign = "left";
  textBaseline = "top";
  fillStyle = "";
  strokeStyle = "";
  measureText(text: string) {
    return { width: measured(text, this.font) };
  }
  fillText() {}
  fillRect() {}
}

/** A canvas factory that records each page drawn on it (pages are complete when their pixels are read). */
function recordingCanvas(): { canvas: CanvasFactory; pages: DrawnPage[] } {
  const pages: DrawnPage[] = [];
  const canvas: CanvasFactory = {
    create(width, height) {
      const page: DrawnPage = { width, height, texts: [], rules: [] };
      const context = width > 100 ? recording(new MeasuredContext(), page) : new MeasuredContext();
      return {
        context: context as never,
        pixels: () => {
          pages.push(structuredClone(page));
          page.texts = [];
          page.rules = [];
          page.strikes = [];
          return { data: new Uint8ClampedArray(4).fill(255), width: 1, height: 1 };
        },
        toPng: async () => new Blob(),
      };
    },
  };
  return { canvas, pages };
}

const messages: Record<string, Record<string, string>> = Object.fromEntries(
  readdirSync(new URL("../../../locales/", import.meta.url)).map((file) => [
    file.replace(/\.json$/, ""),
    JSON.parse(readFileSync(new URL(`../../../locales/${file}`, import.meta.url), "utf8")) as Record<string, string>,
  ]),
);
const LOCALES = Object.keys(messages);

const keys = await generateKeyPair();
const versionHash = randomBytes(32);
const author = await authorRow(
  keys.publicKey,
  versionHash,
  { fullName: "Zélia Autora" },
  { receivedDay: "2026-10-20", exportNo: 1 },
);

/** Each signer's reference code, as their sealed record gives it. */
const codes = new Map<Signer, string>();
async function sealed(entry: Signer) {
  const record = await sealSignerRecord(keys.publicKey, versionHash, entry.values);
  codes.set(entry, formatReferenceCode(record.ciphertextHash));
  return {
    ciphertext: record.ciphertext,
    sealedStatement: await memberStatement(keys.publicKey, versionHash, toHex(record.ciphertextHash), entry.nullifier),
    receivedDay: "2026-11-02",
    exportNo: 1,
  };
}
const submissions = await Promise.all([...SIGNERS, ...WITHDRAWN].map(sealed));
const withdrawal = async (entry: Signer) => ({
  sealedStatement: await sealStatement(keys.publicKey, versionHash, {
    kind: "withdrawal",
    signer: "member",
    data: { challenge: toBase64Url(new Uint8Array(32)), proof: stubProof(entry.nullifier) },
  }),
});
const notices = await Promise.all(WITHDRAWN.map(withdrawal));

interface Drawn {
  pages: DrawnPage[];
  pageCount: number;
  read: ReadList;
}

/** Opens the list and draws it with `count` fields, as the worker does for the author's export page. */
async function drawList(
  count: number,
  locale: string,
  options: {
    /** The signatures in the order the site serves them, from the corpus' order. */
    served?: (rows: typeof submissions) => typeof submissions;
    withdrawals?: typeof notices;
  } = {},
): Promise<Drawn> {
  const { canvas, pages } = recordingCanvas();
  const rows = options.served?.(submissions) ?? submissions;
  const request = await openRequest(
    keys,
    versionHash,
    {
      fields: FIELDS,
      submissions: structuredClone(rows),
      notices: structuredClone(options.withdrawals ?? notices),
      locale,
      messages: messages[locale]!,
      exportNo: 3,
    },
    author,
  );
  await openRows(request, canvas);
  const rendered = await drawnList(
    {
      type: "layout",
      fieldIds: fieldsOf(count).map((field) => field.id),
      day: "2026-11-06",
      title: "Pela Vida Independente das Pessoas com Deficiência",
      recipient: "Presidente da Assembleia da República",
      summary: "Pedimos o direito à vida independente.",
      sections: [],
      versionHashHex: toHex(versionHash),
      exportId: "delivery-lists-test",
      pattern: new Uint8Array(8),
    },
    canvas,
  );
  return { pages, pageCount: rendered.pageCount, read: readList(pages) };
}

/** The lists drawn once for every test below: every form size in Portuguese, and a few in each other language. */
const CASES = [
  ...Array.from({ length: MAX_SIGNER_FIELDS }, (_, index) => ({ count: index + 1, locale: "pt-PT" })),
  ...LOCALES.filter((locale) => locale !== "pt-PT").flatMap((locale) =>
    [1, 2, 3, 6, MAX_SIGNER_FIELDS].map((count) => ({ count, locale })),
  ),
];
const drawn = new Map<string, Drawn>();
const each = (check: (list: Drawn, form: { count: number; locale: string }) => void) => {
  for (const form of CASES) check(drawn.get(`${form.locale} ${form.count}`)!, form);
};
/** A signer's row, served in the corpus' order after the author's. */
const rowOf = (list: Drawn, entry: Signer) => list.read.rows[SIGNERS.indexOf(entry) + 1];
/** A printed row's lines under a field's heading in `locale`. */
const cellOf = (row: PrintedRow, field: FieldDefinition, locale: string) =>
  row.cells.get(labelKey(labelOf(field, locale, messages[locale]!)));
const allText = (list: Drawn) => list.pages.flatMap((page) => page.texts.map((text) => text.text)).join(" ");

beforeAll(async () => {
  for (const form of CASES) drawn.set(`${form.locale} ${form.count}`, await drawList(form.count, form.locale));
}, 120_000);

describe("a delivered list, for every form from one field to the most a petition may ask, in every language", () => {
  it("prints every datum of every signature in full, inside its own cell, with nothing drawn over anything", () => {
    each((list, { count, locale }) => {
      expect(list.read.violations, `${locale}, ${count} fields`).toEqual([]);
      for (const entry of SIGNERS) {
        const row = rowOf(list, entry);
        expect(row, `${locale}, ${count} fields: ${String(entry.values["fullName"])}`).toBeDefined();
        for (const field of fieldsOf(count)) {
          const lines = cellOf(row!, field, locale);
          const value = printedValue(field, entry.values, messages[locale]!);
          expect(lines && printsInFull(value, lines), `${locale}, ${count} fields: ${value} as ${String(lines)}`).toBe(
            true,
          );
        }
      }
    });
  });

  it("prints a withdrawn signature as its row's number and the notice only: none of its data, and not its code, anywhere in the document", () => {
    each((list, { count, locale }) => {
      const text = allText(list);
      for (const entry of WITHDRAWN) {
        const document = (entry.values["identityDocument"] as { number: string }).number;
        for (const datum of [entry.values["fullName"] as string, document, codes.get(entry)!])
          expect(text.includes(datum), `${locale}, ${count} fields: ${datum}`).toBe(false);
      }
      const withdrawnRows = list.read.rows.slice(SIGNERS.length + 1);
      expect(withdrawnRows.map((row) => cellOf(row, FIELDS[0]!, locale))).toEqual(
        WITHDRAWN.map(() => [messages[locale]!["delivery.withdrawnRow"]]),
      );
    });
  });

  it("strikes through the number of a row that does not count, and no other, and writes why in italics", () => {
    each((list, { count, locale }) => {
      const struck = list.pages.flatMap((page) =>
        page.texts
          .filter((text) =>
            page.strikes?.some(
              (bar) => bar.x === text.x && bar.width > text.width && bar.y > text.y && bar.y < text.y + text.size,
            ),
          )
          .map((text) => text.text),
      );
      expect(struck, `${locale}, ${count} fields`).toEqual(
        list.read.rows.slice(SIGNERS.length + 1).map((row) => row.number),
      );
      const italic = list.pages.flatMap((page) => page.texts).filter((text) => text.font.startsWith("italic "));
      expect(italic.map((text) => text.text)).toEqual(WITHDRAWN.map(() => messages[locale]!["delivery.withdrawnRow"]));
    });
  });

  it("ends with the sum: rows less withdrawn and not counted give the signatures collected, the count on the cover", () => {
    each((list, { count, locale }) => {
      const sum = messages[locale]!["delivery.total"]!.replace("{rows}", String(list.read.rows.length))
        .replace("{withdrawn}", String(WITHDRAWN.length))
        .replace("{notCounted}", "0")
        .replace("{count}", String(SIGNERS.length + 1));
      expect(
        list.pages
          .at(-1)!
          .texts.map((text) => text.text)
          .join(" "),
        `${locale}, ${count} fields`,
      ).toContain(sum);
      const included = messages[locale]!["delivery.cover.included"]!.replace("{count}", String(SIGNERS.length + 1));
      expect(list.pages[0]!.texts.map((text) => text.text)).toContain(included);
    });
  });

  it("numbers the rows from 1 in the order the site served them, the author's first, each signature once", async () => {
    each((list, { locale }) => {
      expect(list.read.rows.map((row) => row.number)).toEqual(
        Array.from({ length: submissions.length + 1 }, (_, index) => String(index + 1)),
      );
      expect(cellOf(list.read.rows[0]!, FIELDS[0]!, locale)).toEqual(["Zélia Autora"]);
      const names = list.read.rows.slice(1, SIGNERS.length + 1).map((row) => cellOf(row, FIELDS[0]!, locale)!);
      expect(names.every((lines, index) => printsInFull(String(SIGNERS[index]!.values["fullName"]), lines))).toBe(true);
    });
    const reversed = await drawList(2, "pt-PT", { served: (rows) => rows.slice(0, SIGNERS.length).reverse() });
    const names = reversed.read.rows.slice(1).map((row) => cellOf(row, FIELDS[0]!, "pt-PT")!);
    const expected = SIGNERS.map((entry) => String(entry.values["fullName"])).reverse();
    expect(names.every((lines, index) => printsInFull(expected[index]!, lines))).toBe(true);
  });

  it("gives a withdrawn signature one line, and every page the same signatures it held before, later ones added after", async () => {
    const leaving = SIGNERS[3]!;
    const before = await drawList(8, "pt-PT", { served: (rows) => rows.slice(0, SIGNERS.length), withdrawals: [] });
    const after = await drawList(8, "pt-PT", { withdrawals: [await withdrawal(leaving)] });
    const tablePages = before.read.tables.map((table) => table.page);
    expect(tablePages.length).toBeGreaterThan(2);
    const held = (list: Drawn) => list.read.rows.map((row) => [row.number, row.pages]);
    // The last page of the earlier download takes the later signatures; the pages before it hold what they held.
    const earlier = before.read.rows.filter((row) => !row.pages.includes(tablePages.at(-1)!)).length;
    expect(held(after).slice(0, earlier)).toEqual(held(before).slice(0, earlier));
    const notice = messages["pt-PT"]!["delivery.withdrawnRow"]!;
    const page = after.pages.findIndex((drawnPage) => drawnPage.texts.some((text) => text.text === notice));
    expect(page).toBeLessThan(tablePages.at(-1)!);
    // The height of the row around a text: between the rules across the table.
    const height = (drawnPage: DrawnPage, y: number) => {
      const left = Math.min(...drawnPage.rules.map((rule) => rule.x));
      const rules = drawnPage.rules.filter((rule) => rule.x === left).map((rule) => rule.y);
      return Math.min(...rules.filter((rule) => rule > y)) - Math.max(...rules.filter((rule) => rule < y));
    };
    const at = (list: Drawn, text: string) => list.pages[page]!.texts.find((drawnText) => drawnText.text === text)!;
    const number = rowOf(before, leaving)!.number;
    expect(height(after.pages[page]!, at(after, notice).y)).toBeLessThan(
      height(before.pages[page]!, at(before, number).y) / 2,
    );
    const text = allText(after);
    for (const datum of [String(leaving.values["fullName"]), codes.get(leaving)!])
      expect(text.includes(datum), datum).toBe(false);
  });

  it("says on every page which page it is of how many, and draws as many pages as it says", () => {
    each((list, { locale }) => {
      expect(list.pages).toHaveLength(list.pageCount);
      list.pages.forEach((page, index) => {
        const label = messages[locale]!["delivery.page"]!.replace("{page}", String(index + 1)).replace(
          "{total}",
          String(list.pageCount),
        );
        expect(page.texts.map((text) => text.text)).toContain(label);
      });
    });
  });

  it("prints no signature's reference code anywhere", () => {
    each((list, { count, locale }) => {
      const text = allText(list);
      for (const code of codes.values()) expect(text.includes(code), `${locale}, ${count} fields`).toBe(false);
    });
  });

  it("prints a row that does not count as its struck number and, in italics, that it is not counted and why", async () => {
    const unreadable = { ...submissions[0]!, ciphertext: randomBytes(400) };
    const list = await drawList(3, "pt-PT", { served: (rows) => [...rows.slice(0, 2), unreadable], withdrawals: [] });
    const pt = messages["pt-PT"]!;
    const notice = `${pt["delivery.notCounted"]}: ${pt["delivery.setAside.unreadable"]}`;
    expect(cellOf(list.read.rows.at(-1)!, FIELDS[0]!, "pt-PT")).toEqual([notice]);
    const page = list.pages.find((drawn) => drawn.texts.some((text) => text.text === notice))!;
    const drawnNotice = page.texts.find((text) => text.text === notice)!;
    expect(drawnNotice.font).toMatch(/^italic /);
    const number = page.texts.find((text) => text.text === "4" && text.y === drawnNotice.y)!;
    expect(page.strikes?.some((bar) => bar.x === number.x && bar.width > number.width)).toBe(true);
  });

  it("prints the list in the font the site ships, not in whatever font the device has", () => {
    each((list) => {
      for (const page of list.pages)
        for (const text of page.texts) expect(text.font).toMatch(/^(italic )?(bold )?\d+px "?Public Sans"?,/);
    });
  });
});

describe("a row number", () => {
  it.each([10_000, 100_000])("leaves room for a withdrawn row's notice after struck number %i", (number) => {
    const headings = { number: "N.º", name: "Nome", document: "", details: [], documentTypes: [] };
    const notice = "Assinatura retirada";
    const layout = layoutTable(headings, [{ number, name: "Ana Silva", document: "", details: [], notice }], (text) =>
      measured(text, "bold 26px sans-serif"),
    );
    const page: DrawnPage = { width: layout.size.width, height: layout.size.height, texts: [], rules: [] };
    drawTablePage(recording(new MeasuredContext(), page) as never, "Lista", layout, layout.pages[0]!);
    const strike = page.strikes![0]!;
    expect(strike.x + strike.width).toBeLessThan(page.texts.find((run) => run.text === notice)!.x);
  });

  it("is printed on one line, past 100,000 rows too", () => {
    const measure = (text: string) => measured(text, "bold 26px sans-serif");
    const headings = { number: "N.º", name: "Nome completo", document: "", details: [], documentTypes: [] };
    const layout = layoutTable(
      headings,
      [1, 99_999, 100_000, 1_000_000].map((number) => ({ number, name: "Ana Silva", document: "", details: [] })),
      measure,
    );
    const page: DrawnPage = { width: layout.size.width, height: layout.size.height, texts: [], rules: [] };
    for (const part of layout.pages)
      drawTablePage(recording(new MeasuredContext(), page) as never, "Lista", layout, part);
    for (const number of ["1", "99999", "100000", "1000000"]) {
      const drawn = page.texts.find((text) => text.text === number)!;
      const name = page.texts.find((text) => text.text === "Ana Silva" && text.y === drawn.y)!;
      expect(drawn.x + drawn.width, number).toBeLessThan(name.x);
    }
  });

  it("never moves an earlier row, however long the numbers of the rows after it", () => {
    const measure = (text: string) => measured(text, "bold 26px sans-serif");
    const headings = { number: "N.º", name: "Nome", document: "", details: [], documentTypes: [] };
    const row = (number: number) => ({
      number,
      name: "Maria da Conceição ".repeat(5).trim(),
      document: "",
      details: [],
    });
    const earlier = [1, 9, 99, 999].map(row);
    const alone = layoutTable(headings, earlier, measure);
    const followed = layoutTable(headings, [...earlier, row(1_000), row(1_000_000)], measure);
    expect(followed.header).toEqual(alone.header);
    expect(followed.pages.flat().slice(0, earlier.length)).toEqual(alone.pages.flat());
  });
});

describe("a row", () => {
  it(`prints every name of up to ${NAME_LIMIT} characters in at most two lines, in capitals too, whatever else the form prints`, () => {
    const broken: string[] = [];
    each((list, { count, locale }) => {
      for (const entry of SIGNERS) {
        const name = String(entry.values["fullName"]);
        const lines = cellOf(rowOf(list, entry)!, FIELDS[0]!, locale)!;
        expect(name.length).toBeLessThanOrEqual(NAME_LIMIT);
        if (lines.length > 2) broken.push(`${locale}, ${count} fields: ${name.slice(0, 20)} in ${lines.length} lines`);
      }
    });
    expect(broken).toEqual([]);
  });

  it("prints an identity document's short type and number of up to 20 characters on its first line, the Citizen Card's spaces kept", () => {
    const broken: string[] = [];
    each((list, { count, locale }) => {
      if (count < 2) return;
      for (const entry of SIGNERS) {
        const { type, number } = entry.values["identityDocument"] as { type: string; number: string };
        const line = `${messages[locale]![`pt.documents.${type}.short`]} ${number}`;
        if (!cellOf(rowOf(list, entry)!, FIELDS[1]!, locale)![0]!.startsWith(line))
          broken.push(`${locale}, ${count}: ${line}`);
      }
    });
    expect(broken).toEqual([]);
  });

  it("prints in portrait exactly the forms whose columns fit side by side there, and the others in landscape", async () => {
    const forms: [string[], "portrait" | "landscape"][] = [
      [["fullName"], "portrait"],
      [["fullName", "identityDocument"], "portrait"],
      [["fullName", "email"], "portrait"],
      [["fullName", "birthDate", "member"], "portrait"],
      [["fullName", "identityDocument", "birthDate"], "landscape"],
      [["fullName", "identityDocument", "email"], "landscape"],
      [["fullName", "identityDocument", "birthDate", "email", "postalAddress"], "landscape"],
    ];
    const orientations: string[] = [];
    for (const [ids] of forms) {
      const { canvas, pages } = recordingCanvas();
      const fields = ids.map((id) => FIELDS.find((field) => field.id === id)!);
      const request = { fields, submissions: structuredClone(submissions), messages: messages["pt-PT"]! };
      await openRows(await openRequest(keys, versionHash, request, author), canvas);
      await drawnList(
        {
          type: "layout",
          day: "2026-11-06",
          title: "T",
          recipient: "R",
          summary: "S",
          sections: [],
          versionHashHex: "00",
          exportId: "x",
          pattern: new Uint8Array(8),
        },
        canvas,
      );
      orientations.push(readList(pages).tables[0]!.landscape ? "landscape" : "portrait");
    }
    expect(orientations).toEqual(forms.map(([, orientation]) => orientation));
  });
});
