// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readdirSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { FIELD_CATALOG } from "@petitions/region-pt";
import {
  canonicalBytes,
  formatReferenceCode,
  fromHex,
  guestWithdrawalTag,
  sealBytes,
  LABELS,
  randomBytes,
  sha256,
  toBase64Url,
  toHex,
} from "@petitions/crypto";
import { generateKeyPair } from "@petitions/crypto/open";
import { checkOpenedRecordShape, type SetAsideReason } from "../src/delivery/record-shape.ts";
import {
  drawTablePage,
  layoutTable,
  wrapCell,
  type TableHeadings,
  type TableLayout,
  type TableRow,
} from "../src/delivery/draw.ts";
import { pdfPageSizes, readList, recording, type DrawnPage } from "./delivery-reading.ts";
import { EMAIL_FIELD } from "./email-field.ts";
import {
  cancel,
  openRows,
  previewPage,
  useProofCheck,
  type CanvasFactory,
  type OpenRequest,
} from "../src/workers/render-core.ts";
import { renderState } from "../src/workers/render-core/jobs.ts";
import { sealSignerRecord } from "../src/protocol/record.ts";
import { sealRecord } from "@petitions/crypto";
import { sealStatement } from "@petitions/core/statement";
import { authorRow, drawnList, fakeCanvas, memberStatement, openRequest, stubProof } from "./statements.ts";

// Members' proofs are stubs here: real ones are verified in withdrawal-proof.test.ts.
useProofCheck(() => Promise.resolve(true));

const fields = [...FIELD_CATALOG.filter((field) => ["fullName", "identityDocument"].includes(field.id)), EMAIL_FIELD];
const measure = (text: string) => text.length * 10;

/** A canvas that writes down every text drawn on it into `texts`. */
function textCanvas(texts: string[]): CanvasFactory {
  return {
    create(width, height) {
      const surface = fakeCanvas.create(width, height);
      return {
        ...surface,
        context: new Proxy(surface.context, {
          get: (target, key) => (key === "fillText" ? (text: string) => texts.push(text) : Reflect.get(target, key)),
        }),
      };
    },
  };
}

it("names every reason a row is set aside for, in every language", () => {
  const reasons = {
    unreadable: 1,
    "wrong-version": 1,
    "other-version": 1,
    malformed: 1,
    "too-large": 1,
  } satisfies Record<SetAsideReason, 1>;
  const locales = new URL("../../../locales/", import.meta.url);
  for (const file of readdirSync(locales)) {
    const messages = JSON.parse(readFileSync(new URL(file, locales), "utf8")) as Record<string, string>;
    for (const reason of Object.keys(reasons))
      expect(messages[`delivery.setAside.${reason}`], `${file} ${reason}`).toBeTruthy();
  }
});

describe("structural limits", () => {
  const check = (values: Record<string, unknown>) => checkOpenedRecordShape(fields, { _version: 1, ...values });
  it("accepts the shapes the form produces and sets aside everything else with a reason", () => {
    expect(check({ fullName: "Ana", identityDocument: { type: "cc", number: "1" } }).ok).toBe(true);
    expect(check({ fullName: { nested: "x" } })).toEqual({ ok: false, reason: "malformed" });
    expect(check({ identityDocument: { type: "cc" } })).toEqual({ ok: false, reason: "malformed" });
    expect(check({ identityDocument: null })).toEqual({ ok: false, reason: "malformed" });
    expect(check({ fullName: null })).toEqual({ ok: false, reason: "malformed" });
    expect(check({ fullName: "x".repeat(100) }).ok).toBe(true);
    expect(check({ fullName: "x".repeat(101) })).toEqual({ ok: false, reason: "too-large" });
    expect(check({ identityDocument: { type: "cc", number: "W".repeat(20) } }).ok).toBe(true);
    expect(check({ identityDocument: { type: "cc", number: "1".repeat(21) } })).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(check({ identityDocument: { type: "cc", number: "12345678 9 ZZ1" } }).ok).toBe(true);
    expect(check({ identityDocument: { type: "cc", number: "1234_5678" } })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
  it("drops the keys it does not know, and reads no other version", () => {
    const extra = Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`f${index}`, { nested: "x" }]));
    expect(check({ fullName: "Ana", ...extra, _later: "x" })).toEqual({
      ok: true,
      fields: { _version: 1, fullName: "Ana" },
    });
    for (const version of [undefined, 2, "1"])
      expect(checkOpenedRecordShape(fields, { fullName: "Ana", _version: version })).toEqual({
        ok: false,
        reason: "other-version",
      });
  });
  it("never throws, whatever the record's fields hold", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (value) => {
        for (const values of [value, { ...value, _version: 1 }])
          expect(typeof checkOpenedRecordShape(fields, values).ok).toBe("boolean");
      }),
    );
  });
});

describe("the printed table loses nothing", () => {
  const headings = (details: TableHeadings["details"] = []): TableHeadings => ({
    number: "No.",
    name: "Name",
    document: "",
    details,
    documentTypes: [],
  });
  const card = (number: number, name: string, details: string[] = []): TableRow => ({
    number,
    name,
    document: "",
    details,
  });
  /** Draws each table page of `layout` on a context that measures 10 units a character at 26 px. */
  const drawn = (layout: TableLayout): DrawnPage[] =>
    layout.pages.map((part) => {
      const page: DrawnPage = { width: layout.size.width, height: layout.size.height, texts: [], rules: [] };
      const context = {
        font: "",
        textAlign: "left",
        fillStyle: "",
        measureText(text: string) {
          return { width: (measure(text) * Number(/(\d+)px/.exec(this.font)![1])) / 26 };
        },
        fillText() {},
        fillRect() {},
      };
      drawTablePage(recording(context, page) as never, "List", layout, part);
      page.rules.push({ x: 120, y: layout.size.height - 108, width: layout.size.width - 240 });
      return page;
    });

  it("continues a row taller than a page on the next, repeating its number, without losing a line", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const layout = layoutTable(
      headings([{ label: "Address", type: "postalAddress" }]),
      [card(1, "Ana", [text])],
      measure,
    );
    const pages = drawn(layout);
    expect(pages.length).toBeGreaterThan(1);
    const printed = pages.flatMap((page) => page.texts.map((drawnText) => drawnText.text));
    expect(printed.filter((line) => line.startsWith("line "))).toEqual(text.split("\n"));
    for (const page of pages) {
      expect(page.texts.map((drawnText) => drawnText.text)).toContain("1");
      for (const drawnText of page.texts) expect(drawnText.y + 30).toBeLessThan(layout.size.height - 120);
    }
  });

  it("breaks the pages alike when a row taller than a page does not count, and draws it over no other row", () => {
    const address = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const columns = headings([{ label: "Address", type: "postalAddress" }]);
    const rows = [card(1, "Ana", [address]), card(2, "Bia", ["Rua A"])];
    const counted = layoutTable(columns, rows, measure);
    const struck = layoutTable(columns, [{ ...rows[0]!, notice: "withdrawn" }, rows[1]!], measure);
    const numbers = (layout: TableLayout) =>
      drawn(layout).map((page) => page.texts.map((text) => text.text).filter((text) => text === "1" || text === "2"));
    expect(numbers(struck)).toEqual(numbers(counted));
    for (const page of drawn(struck))
      expect(new Set(page.texts.map((text) => `${text.x},${text.y}`)).size).toBe(page.texts.length);
  });

  it("prints a hostile name in one row of ordinary height and accented names as they were written", () => {
    const written = [
      "José",
      "Zoë",
      "João Conceição Simões",
      "José".normalize("NFD"),
      "Nguyễn Thị Ánh".normalize("NFD"),
      "בְּרֵאשִׁ֖ית", // three marks on one letter
      "o\u0302\u0303\u0304\u0323", // four
      "Ana 👩\u200d👩\u200d👧", // joiners between pictures
    ];
    const hostile = [
      `Z${"\u0301".repeat(240)}`,
      `Ana${"\n".repeat(900)}Silva`,
      "Ana \u202eavliS\u2066\u200f",
      "Ana\u2028\u0007Silva",
      `Z${"\u0301\u0301\u0301\u0301\u200d".repeat(60)}`, // joiners between the marks
    ];
    const names = [...written, ...hostile];
    const read = readList(
      drawn(
        layoutTable(
          headings(),
          names.map((name, index) => card(index + 1, name)),
          measure,
        ),
      ),
    );
    expect(read.violations).toEqual([]);
    const printed = read.rows.map((row) => row.cells.get("Name")!);
    expect(printed.map((lines) => lines.length)).toEqual(names.map(() => 1));
    expect(printed.slice(0, written.length).map((lines) => lines[0])).toEqual(written);
    expect(printed.slice(written.length).map((lines) => lines[0])).toEqual([
      `Z${"\u0301".repeat(4)}`,
      "Ana Silva",
      "Ana avliS",
      "Ana Silva",
      `Z${"\u0301".repeat(4)}`,
    ]);
    // An address keeps its lines, one break where the signer sent many.
    const address = layoutTable(
      headings([{ label: "Address", type: "postalAddress" }]),
      [card(1, "Ana", [`Rua A, 1${"\n".repeat(900)}1000 Lisboa`])],
      measure,
    );
    expect(readList(drawn(address)).rows[0]!.cells.get("Address")).toEqual(["Rua A, 1", "1000 Lisboa"]);
  });

  it("wrapped lines give back the exact value and fit the column", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.integer({ min: 2, max: 40 }), (text, columns) => {
        const width = columns * 10;
        const lines = wrapCell(text, width, measure);
        expect(lines.join("")).toBe(text);
        for (const line of lines) expect(measure(line.replace(/\n$/, "").trimEnd())).toBeLessThanOrEqual(width);
      }),
    );
  });

  it("prints a signature whose values fit their columns on one line, the document at its right", () => {
    const rows = [1, 2, 3].map((number) => ({ number, name: "Ana Silva", document: "CC 1", details: ["Braga"] }));
    const table = { ...headings([{ label: "Parish", type: "text" }]), document: "Document", documentTypes: ["CC"] };
    const [page] = drawn(layoutTable(table, rows, measure));
    const lineOf = (number: number) => {
      const { y } = page!.texts.find((text) => text.text === String(number))!;
      return page!.texts.filter((text) => text.y === y).map((text) => text.text);
    };
    expect(rows.map((row) => lineOf(row.number))).toEqual(
      rows.map(({ number }) => [`${number}`, "Ana Silva", "Braga", "CC 1"]),
    );
    expect(page!.texts.filter((text) => text.text === "Braga")).toHaveLength(rows.length);
  });

  it("keeps every row whole on one page, and repeats the header on every page", () => {
    const rows = Array.from({ length: 120 }, (_, index) =>
      card(index + 1, `Nome ${"muito ".repeat(index % 9)}comprido`, ["Rua ".repeat(index % 30)]),
    );
    const layout = layoutTable(headings([{ label: "Morada", type: "postalAddress" }]), rows, measure);
    const read = readList(drawn(layout));
    expect(read.violations).toEqual([]);
    expect(read.tables.length).toBeGreaterThan(1);
    for (const table of read.tables) expect(table.headers[1]).toEqual(["Name"]);
    expect(read.rows.map((row) => row.number)).toEqual(rows.map((row) => String(row.number)));
    for (const row of read.rows) expect(row.pages).toHaveLength(1);
  });
});

describe("hostile rows never block the list", () => {
  it("opens the good rows, sets the others aside with a reason, and draws", async () => {
    const keys = await generateKeyPair();
    const versionHash = randomBytes(32);
    const row = async (
      values: Record<string, unknown>,
      options: { version?: Uint8Array; badStatement?: boolean } = {},
    ) => {
      const sealed = await sealSignerRecord(keys.publicKey, options.version ?? versionHash, values);
      return {
        ciphertext: sealed.ciphertext,
        sealedStatement: await memberStatement(
          keys.publicKey,
          versionHash,
          options.badStatement ? toHex(randomBytes(32)) : toHex(sealed.ciphertextHash),
          BigInt(`0x${toHex(randomBytes(8))}`).toString(),
        ),
        receivedDay: "2026-10-25",
        exportNo: 1,
      };
    };
    let deep: unknown = "x";
    for (let index = 0; index < 1_500; index++) deep = { deep };
    const submissions = [
      await row({ fullName: "Ana Lopes", identityDocument: { type: "cc", number: "123456789ZZ1" } }),
      await row({ fullName: "Rui Dias", identityDocument: { type: "cc", number: "987654321ZZ2" } }), // bad check digit
      { ciphertext: randomBytes(400), sealedStatement: randomBytes(200), receivedDay: "2026-10-25", exportNo: 1 },
      await row({ fullName: "Outra" }, { version: randomBytes(32) }),
      await row({ fullName: "Sem conta" }, { badStatement: true }),
      await row({ identityDocument: null }),
      await row({ fullName: deep }),
      { ...(await row({ fullName: "y".repeat(1_000_000) })) },
    ];
    const notices = [{ sealedStatement: randomBytes(100) }];
    const request = { fields, submissions: structuredClone(submissions), notices };
    const opened = await openRows(await openRequest(keys, versionHash, request), fakeCanvas);
    expect(opened.opened).toBe(3);
    expect(opened.setAside.map((entry) => entry.reason).sort()).toEqual([
      "malformed",
      "malformed",
      "malformed",
      "too-large",
      "unreadable",
      "unreadable",
    ]);
    expect(opened.unreadableNotices).toBe(1);
    // A cancel that comes after its job ended stops nothing: the next job runs to the end.
    cancel();
    const renderRequest = {
      type: "layout" as const,
      day: "2026-10-25",
      title: "T",
      recipient: "R",
      summary: "S",
      sections: [],
      versionHashHex: "00",
      exportId: "x",
      pattern: new Uint8Array(8),
    };
    const rendered = await drawnList(renderRequest, fakeCanvas);
    // Rui's check digit fails, and he is on the list: no check of the form's leaves a signature out.
    expect(rendered.printed).toBe(3);
  });
});

it("keeps the open list for more lists, and the last list laid out for its preview and its file, drawn again on each request", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: "Ana Lopes" });
  const submission = {
    ciphertext: sealed.ciphertext,
    sealedStatement: await memberStatement(keys.publicKey, versionHash, toHex(sealed.ciphertextHash)),
    receivedDay: "2026-10-25",
    exportNo: 2,
  };
  await openRows(await openRequest(keys, versionHash, { fields, submissions: [submission], exportNo: 2 }), fakeCanvas);
  const request = {
    type: "layout" as const,
    day: "2026-10-25",
    title: "T",
    recipient: "R",
    summary: "S",
    sections: [],
    versionHashHex: "00",
    exportId: "x",
    pattern: new Uint8Array(8),
  };
  await expect(previewPage(0)).rejects.toThrow("nothing drawn");
  const first = await drawnList(request, fakeCanvas);
  expect(first.printed).toBe(2);
  expect(await previewPage(first.pageCount - 1)).toBeInstanceOf(Blob);
  await expect(previewPage(first.pageCount)).rejects.toThrow("nothing drawn");
  // A second download draws the whole file again, from its first page.
  const again = new Uint8Array(await (await drawnList(request, fakeCanvas)).pdf.arrayBuffer());
  expect(again).toEqual(new Uint8Array(await first.pdf.arrayBuffer()));
  expect(await pdfPageSizes(again)).toHaveLength(first.pageCount);
});

const memberNotice = (publicKey: Uint8Array, versionHash: Uint8Array, nullifier: string) =>
  sealStatement(publicKey, versionHash, {
    kind: "withdrawal",
    signer: "member",
    data: { challenge: toBase64Url(new Uint8Array(32)), proof: stubProof(nullifier) },
  });

it("binds the permanent author row to signed hashes and resists notices from either role", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  const author = await authorRow(
    keys.publicKey,
    versionHash,
    { fullName: "Ana Autora" },
    {
      receivedDay: "2026-10-25",
      exportNo: 1,
      nullifier: "101",
    },
  );
  const ciphertextHash = author.authorEvidence.authorCiphertextHash;
  // Notices whose proofs pass, naming the author's publication identity (101) and an ordinary one (202).
  const notices = await Promise.all(
    ["101", "202"].map(async (nullifier) => ({
      sealedStatement: await memberNotice(keys.publicKey, versionHash, nullifier),
    })),
  );
  const request = await openRequest(
    keys,
    versionHash,
    { notices, fields: fields.filter((field) => field.id === "fullName") },
    author,
  );
  const opened = await openRows(structuredClone(request), fakeCanvas);
  expect(opened.opened).toBe(1);
  expect(opened.withdrawnCount).toBe(0);
  expect(opened.uncheckedNotices).toBe(0);
  expect(opened.setAside).toEqual([]);
  const tampered = structuredClone(request);
  tampered.submissions[0]!.sealedStatement = await memberStatement(keys.publicKey, versionHash, ciphertextHash, "202");
  // Each is told to the author in the words for a list that does not match the publication.
  const integrity = { code: "list-integrity" };
  await expect(openRows(tampered, fakeCanvas)).rejects.toMatchObject(integrity);
  await expect(openRows({ ...structuredClone(request), submissions: [] }, fakeCanvas)).rejects.toMatchObject(integrity);
  // Another petition's key: the author's own record does not open, so the list is not read.
  const otherKey = (await generateKeyPair()).privateKey;
  await expect(openRows({ ...structuredClone(request), privateKey: otherKey }, fakeCanvas)).rejects.toMatchObject(
    integrity,
  );
});

it("sets aside a row labelled the author's that the publication does not name, and still withdraws its signer", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  const row = async (name: string, signer: "author" | "member") => {
    const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: name });
    const ciphertextHash = toHex(sealed.ciphertextHash);
    return {
      ciphertext: sealed.ciphertext,
      sealedStatement:
        signer === "author"
          ? await sealStatement(keys.publicKey, versionHash, {
              kind: "signature",
              signer: "author",
              data: { ciphertextHash, proof: { kind: "publication", nullifier: "303" } },
            })
          : await memberStatement(keys.publicKey, versionHash, ciphertextHash, "303"),
      receivedDay: "2026-10-25",
      exportNo: 1,
    };
  };
  const opened = await openRows(
    await openRequest(keys, versionHash, {
      submissions: [await row("Bruno Falso", "author"), await row("Bruno Falso", "member")],
      notices: [{ sealedStatement: await memberNotice(keys.publicKey, versionHash, "303") }],
      fields: fields.filter((field) => field.id === "fullName"),
    }),
    fakeCanvas,
  );
  expect(opened.setAside.map((entry) => entry.reason)).toEqual(["malformed"]);
  expect(opened.opened).toBe(1);
  expect(opened.withdrawnCount).toBe(1);
  expect(opened.uncheckedNotices).toBe(0);
});

it("omits unselected fields from rasters without changing who is on the list", async () => {
  const keys = await generateKeyPair(),
    versionHash = randomBytes(32);
  const selection = fields.filter((field) => ["fullName", "email"].includes(field.id));
  const sealed = await sealSignerRecord(keys.publicKey, versionHash, {
    fullName: "Ana Silva",
    email: "not-for-recipient@example.test",
  });
  const statement = await memberStatement(keys.publicKey, versionHash, toHex(sealed.ciphertextHash));
  const submission = {
    ciphertext: sealed.ciphertext,
    sealedStatement: statement,
    receivedDay: "2026-10-25",
    exportNo: 1,
  };
  await openRows(
    await openRequest(keys, versionHash, { submissions: [submission], fields: selection, locale: "en" }),
    fakeCanvas,
  );
  const texts: string[] = [];
  const canvas = textCanvas(texts);
  const request = {
    type: "layout" as const,
    day: "2026-10-25",
    title: "Synthetic petition",
    recipient: "Recipient",
    summary: "",
    sections: [],
    versionHashHex: toHex(versionHash),
    exportId: "public-export",
    pattern: new Uint8Array(8),
  };
  await expect(drawnList({ ...request, fieldIds: [] }, canvas)).rejects.toThrow();
  await expect(drawnList({ ...request, fieldIds: ["invented"] }, canvas)).rejects.toThrow();
  const result = await drawnList({ ...request, fieldIds: ["fullName"] }, canvas);
  expect(result.printed).toBe(2);
  expect(texts.join(" ")).toContain("Ana Silva");
  expect(texts.join(" ")).not.toContain("not-for-recipient@example.test");
  expect(texts.join(" ")).not.toContain("email");
});

it("opens a list the log began with another signature, in that order, without calling the first row the author's", async () => {
  const keys = await generateKeyPair(),
    versionHash = randomBytes(32);
  const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: "Ana Silva" });
  const submission = {
    ciphertext: sealed.ciphertext,
    sealedStatement: await memberStatement(keys.publicKey, versionHash, toHex(sealed.ciphertextHash)),
    receivedDay: "2026-10-25",
    exportNo: 1,
  };
  const request = await openRequest(keys, versionHash, {
    submissions: [submission],
    fields: fields.filter((field) => field.id === "fullName"),
    messages: { "delivery.cover.authorFirst": "primeira-do-autor" },
  });
  request.submissions.reverse();
  expect((await openRows(request, fakeCanvas)).opened).toBe(2);
  const texts: string[] = [];
  const canvas = textCanvas(texts);
  await drawnList(
    {
      type: "layout",
      day: "2026-10-25",
      title: "T",
      recipient: "R",
      summary: "",
      sections: [],
      versionHashHex: toHex(versionHash),
      exportId: "x",
      pattern: new Uint8Array(8),
    },
    canvas,
  );
  const drawn = texts.join(" ");
  expect(drawn.indexOf("Ana Silva")).toBeLessThan(drawn.indexOf("Zélia Autora"));
  expect(drawn).not.toContain("primeira-do-autor");
});

it("prints an identical sealed record once, whatever tickets it came under, and opens the list when a copy names the author's", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  const author = await authorRow(
    keys.publicKey,
    versionHash,
    { fullName: "Zélia Autora" },
    { receivedDay: "2026-10-25", exportNo: 1 },
  );
  const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: "Ana Repetida" });
  const copy = async (nullifier: string) => ({
    ciphertext: sealed.ciphertext.slice(),
    sealedStatement: await memberStatement(keys.publicKey, versionHash, toHex(sealed.ciphertextHash), nullifier),
    receivedDay: "2026-10-25",
    exportNo: 1,
  });
  const authorCopy = {
    ...author.submission,
    ciphertext: author.submission.ciphertext.slice(),
    sealedStatement: await memberStatement(keys.publicKey, versionHash, author.authorEvidence.authorCiphertextHash),
  };
  const submissions = [await copy("1"), await copy("2"), await copy("1"), authorCopy];
  const opened = await openRows(
    await openRequest(
      keys,
      versionHash,
      { submissions, fields: fields.filter((field) => field.id === "fullName"), locale: "en" },
      author,
    ),
    fakeCanvas,
  );
  expect(opened.setAside).toEqual([]);
  const texts: string[] = [];
  const rendered = await drawnList(
    {
      type: "layout",
      day: "2026-10-25",
      title: "T",
      recipient: "R",
      summary: "S",
      sections: [],
      versionHashHex: "00",
      exportId: "x",
      pattern: new Uint8Array(8),
    },
    textCanvas(texts),
  );
  expect(texts.filter((text) => text === "Ana Repetida")).toHaveLength(1);
  expect(texts.filter((text) => text === "Zélia Autora")).toHaveLength(1);
  expect(rendered.printed).toBe(2);
});

describe("a member's proof is verified only where a withdrawal names its nullifier", () => {
  const fullName = fields.filter((field) => field.id === "fullName");
  /** Rows whose stub proofs verify unless their points are 2s, counting each check. */
  async function setup() {
    const keys = await generateKeyPair();
    const versionHash = randomBytes(32);
    const checked: string[] = [];
    useProofCheck(async (proof) => (checked.push(proof.nullifier), proof.points[0] !== "2"));
    const row = async (name: string, nullifier: string, valid = true) => {
      const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: name });
      const proof = { ...stubProof(nullifier), ...(valid ? {} : { points: Array(8).fill("2") as never }) };
      const sealedStatement = await sealStatement(keys.publicKey, versionHash, {
        kind: "signature",
        signer: "member",
        data: { ciphertextHash: toHex(sealed.ciphertextHash), ticketToken: toBase64Url(new Uint8Array(32)), proof },
      });
      return { ciphertext: sealed.ciphertext, sealedStatement, receivedDay: "2026-10-25", exportNo: 1 };
    };
    const open = async (submissions: Awaited<ReturnType<typeof row>>[], notices: string[] = []) =>
      openRows(
        await openRequest(keys, versionHash, {
          submissions,
          notices: await Promise.all(
            notices.map(async (nullifier) => ({
              sealedStatement: await memberNotice(keys.publicKey, versionHash, nullifier),
            })),
          ),
          fields: fullName,
        }),
        fakeCanvas,
      );
    return { row, open, checked };
  }
  it("sets aside a row a verified withdrawal names when its own proof fails, rather than withdrawing it", async () => {
    const { row, open } = await setup();
    const opened = await open([await row("Ana Silva", "5", false)], ["5"]);
    expect(opened.setAside.map((entry) => entry.reason)).toEqual(["malformed"]);
    expect(opened.withdrawnCount).toBe(0);
  });

  it("does not verify a row no withdrawal names, even one whose nullifier another row shares", async () => {
    const { row, open, checked } = await setup();
    const opened = await open(
      [
        await row("Ana Silva", "5", false),
        await row("Ana M. Silva", "5", false),
        await row("Rui Dias", "6"),
        await row("Rita", "7"),
      ],
      ["7"],
    );
    // The notice and Rita's withdrawn row only.
    expect(checked).toEqual(["7", "7"]);
    expect(opened.setAside).toEqual([]);
    expect(opened.withdrawnCount).toBe(1);
    expect(opened.opened).toBe(4);
  });

  afterAll(() => useProofCheck(() => Promise.resolve(true)));
});

describe("guest rows: tagged by the withdrawal tag sealed in the record, withdrawn by its secret", () => {
  const petitionId = crypto.randomUUID();
  const day = "2026-11-20";
  const fullName = fields.filter((field) => field.id === "fullName");

  type Label = "guest" | "member" | "author";
  async function setup() {
    const keys = await generateKeyPair();
    const versionHash = randomBytes(32);
    const versionHex = toHex(versionHash);
    /** Bytes sealed under the statement label as given: not even a record. */
    const seal = (value: unknown) =>
      sealBytes(keys.publicKey, canonicalBytes(value), LABELS.sealStatement, versionHash);
    /** A statement record with any fields, as anyone holding the public key could seal one. */
    const rawStatement = (fields: Record<string, unknown>) =>
      sealRecord(keys.publicKey, { v: 1, versionHash: versionHex, fields }, LABELS.sealStatement);
    const author = await authorRow(
      keys.publicKey,
      versionHash,
      { fullName: "Zélia Autora" },
      {
        receivedDay: day,
        exportNo: 1,
      },
    );
    const statement = (signer: Label, ciphertextHash: string) =>
      signer === "member"
        ? memberStatement(keys.publicKey, versionHash, ciphertextHash)
        : sealStatement(
            keys.publicKey,
            versionHash,
            signer === "guest"
              ? { kind: "signature", signer, data: { ciphertextHash, proof: { kind: "none" } } }
              : { kind: "signature", signer, data: { ciphertextHash, proof: { kind: "publication", nullifier: "7" } } },
          );
    /** A guest row: a record whose hidden field is the tag `guestWithdrawalTag(petitionId, secret)`. */
    const guestRow = async (name: string, secret: Uint8Array, label: Label = "guest") => {
      const guestTag = toHex(await guestWithdrawalTag(petitionId, secret));
      const sealed = await sealSignerRecord(keys.publicKey, versionHash, { fullName: name }, { guestTag });
      return {
        ciphertext: sealed.ciphertext,
        sealedStatement: await statement(label, toHex(sealed.ciphertextHash)),
        receivedDay: day,
        exportNo: 1,
      };
    };
    const notice = async (secret: unknown) => ({
      sealedStatement: await rawStatement({
        _version: 1,
        _kind: "withdrawal",
        _signer: "guest",
        _data: { proof: { kind: "secret", secret } },
      }),
    });
    const open = (
      submissions: Awaited<ReturnType<typeof guestRow>>[],
      notices: { sealedStatement: Uint8Array }[],
      guestSignatures = true,
    ) =>
      openRequest(
        keys,
        versionHash,
        { submissions, notices, petitionId, guestSignatures, fields: fullName, locale: "en" },
        author,
      ).then((request) => openRows(request, fakeCanvas));
    /**
     * A row sealed as given, with a member's or a guest's statement: a record as anyone holding the public key
     * could write it, in any shape, so sealed byte by byte (`sealRecord` seals the envelope's members only).
     */
    const rawRow = async (record: unknown, label: Label) => {
      const json = canonicalBytes(record);
      const padded = new Uint8Array(Math.ceil((json.length + 1) / 256) * 256);
      padded.set(json);
      padded[json.length] = 0x80;
      const ciphertext = await sealBytes(keys.publicKey, padded, LABELS.sealRecord, versionHash);
      return {
        ciphertext,
        sealedStatement: await statement(label, toHex(await sha256(ciphertext))),
        receivedDay: day,
        exportNo: 1,
      };
    };
    return { guestRow, rawRow, notice, open, seal, rawStatement, versionHash: versionHex };
  }

  it("opens guest rows and applies a notice whose secret matches, without a proof", async () => {
    const { guestRow, notice, open } = await setup();
    const ana = randomBytes(16);
    const result = await open(
      [await guestRow("Ana Silva", ana), await guestRow("Bruno Costa", randomBytes(16))],
      [await notice(toBase64Url(ana))],
    );
    expect(result.setAside).toEqual([]);
    expect(result.opened).toBe(2);
    expect(result.withdrawnCount).toBe(1);
    expect(result.uncheckedNotices).toBe(0);
  });

  it("sets a row aside when its record's signer, its tag and its statement disagree", async () => {
    const { guestRow, open, rawRow, versionHash } = await setup();
    const tag = toHex(randomBytes(32));
    const row = (fields: Record<string, unknown>, label: Label) =>
      rawRow({ v: 1, versionHash, fields: { _version: 1, fullName: "Ana Silva", ...fields } }, label);
    const disagreeing = [
      await guestRow("Ana Silva", randomBytes(16), "member"),
      await row({ _signer: "member" }, "guest"),
      await row({ _signer: "member", _guestWithdrawalTag: tag }, "member"),
      await row({ _signer: "guest" }, "guest"),
      await row({ _signer: "guest", _guestWithdrawalTag: "not a tag" }, "guest"),
      await row({ _guestWithdrawalTag: tag }, "guest"),
      await row({ _signer: "admin" }, "member"),
      // The author's label on a row the published hashes do not name.
      await row({ _signer: "author" }, "author"),
      await rawRow({ v: 2, versionHash, fields: { _signer: "guest" }, day, withdrawal: tag }, "guest"),
      await rawRow({ v: 1, versionHash, fields: { _signer: "member" }, day }, "member"),
    ];
    expect((await open(disagreeing, [])).setAside.map((item) => item.reason)).toEqual(
      disagreeing.map(() => "malformed"),
    );
    // On a members-only petition a tag is malformed.
    const membersOnly = await open([await guestRow("Ana Silva", randomBytes(16))], [], false);
    expect(membersOnly.setAside.map((item) => item.reason)).toEqual(["malformed"]);
  });

  it("opens only this release's version, without what it does not know, and prints the others as not counted, with why", async () => {
    const { open, rawRow, rawStatement, versionHash } = await setup();
    const tag = toHex(randomBytes(32));
    const fields = { fullName: "Ana Silva", _version: 1, _signer: "guest", _guestWithdrawalTag: tag };
    const record = (changed: Record<string, unknown>) =>
      rawRow({ v: 1, versionHash, fields: { ...fields, ...changed } }, "guest");
    const withStatement = async (changed: Record<string, unknown>, data: Record<string, unknown> = {}) => {
      const row = await record({});
      const ciphertextHash = toHex(await sha256(row.ciphertext));
      const _data = { ciphertextHash, proof: { kind: "none" }, ...data };
      const statement = { _version: 1, _kind: "signature", _signer: "guest", _data, ...changed };
      return { ...row, sealedStatement: await rawStatement(statement) };
    };
    const later = [await record({ _version: undefined }), await record({ _version: 2 })];
    const laterStatements = [await withStatement({ _version: undefined }), await withStatement({ _version: 2 })];
    const bruno = { fullName: "Bruno Costa", _guestWithdrawalTag: toHex(randomBytes(32)) };
    const extras = [await record({ ...bruno, _later: "x" }), await withStatement({ _later: "x" }, { _later: "x" })];
    const result = await open([...later, ...laterStatements, ...extras], []);
    expect(result.setAside.map((item) => item.reason)).toEqual(
      [...later, ...laterStatements].map(() => "other-version"),
    );
    const counted = renderState.opened!.rows.filter((row) => row.state === "counted");
    expect(counted.slice(1).map((row) => row.fields)).toEqual([{ ...fields, ...bruno }, fields]);
    const texts: string[] = [];
    const canvas: CanvasFactory = {
      create(width, height) {
        const surface = fakeCanvas.create(width, height);
        const context = new Proxy(surface.context, {
          get: (target, key) => (key === "fillText" ? (text: string) => texts.push(text) : Reflect.get(target, key)),
        });
        return { ...surface, context };
      },
    };
    await drawnList(
      {
        type: "layout",
        day,
        title: "T",
        recipient: "R",
        summary: "S",
        sections: [],
        versionHashHex: versionHash,
        exportId: "x",
        pattern: new Uint8Array(8),
      },
      canvas,
    );
    // Each prints why it is not counted (the keys, as these lists have no messages), and no code.
    expect(texts.filter((text) => text === "delivery.notCounted: delivery.setAside.other-version")).toHaveLength(
      result.setAside.length,
    );
    for (const { ciphertextHash } of result.setAside)
      expect(texts.join("\n")).not.toContain(formatReferenceCode(fromHex(ciphertextHash)));
  });

  // Bad values one by one are statement.test.ts's: here, that none of them stops the list.
  it("sets aside a row whose statement is not one, counts notices that are not, and still opens the list", async () => {
    const { guestRow, notice, open, seal, rawStatement } = await setup();
    const row = await guestRow("Ana Silva", randomBytes(16));
    const nullStatement = { ...(await guestRow("Bruno Costa", randomBytes(16))), sealedStatement: await seal(null) };
    const notices = [
      await notice("not base64url!"),
      { sealedStatement: await seal(null) },
      { sealedStatement: await rawStatement({ nullifier: 7 }) },
    ];
    const result = await open([row, nullStatement], notices);
    expect(result.opened).toBe(2);
    expect(result.setAside.map((item) => item.reason)).toEqual(["malformed"]);
    expect(result.withdrawnCount).toBe(0);
    expect(result.uncheckedNotices).toBe(3);
    expect(result.unreadableNotices).toBe(0);
  });

  it("does not apply guest notices on a members-only petition", async () => {
    const { notice, open } = await setup();
    const result = await open([], [await notice(toBase64Url(randomBytes(16)))], false);
    expect(result.uncheckedNotices).toBe(1);
  });
});

it("opens and draws a list fetched a page at a time exactly as the same list given at once", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  const signature = async (values: Record<string, unknown>, nullifier: string) => {
    const sealed = await sealSignerRecord(keys.publicKey, versionHash, values);
    const sealedStatement = await memberStatement(keys.publicKey, versionHash, toHex(sealed.ciphertextHash), nullifier);
    return { ciphertext: sealed.ciphertext, sealedStatement, receivedDay: "2026-10-26", exportNo: 1 };
  };
  const submissions = await Promise.all(
    Array.from({ length: 150 }, (_, index) =>
      signature({ fullName: `Pessoa ${index} Lopes`, email: `pessoa${index}@exemplo.pt` }, String(1000 + index)),
    ),
  );
  // Across pages: a record sent again, one account's second signature, a similar name and an unreadable row.
  submissions.push(structuredClone(submissions[3]!), await signature({ fullName: "Outra Pessoa" }, "1005"));
  submissions.push(await signature({ fullName: "Pessoa 7 Lopez" }, "77"));
  submissions.push({ ciphertext: randomBytes(400), sealedStatement: randomBytes(200), receivedDay: "x", exportNo: 1 });
  const notices = await Promise.all(
    ["1010", "1011", "1010"].map(async (nullifier) => ({
      sealedStatement: await memberNotice(keys.publicKey, versionHash, nullifier),
    })),
  );
  const once = await openRequest(keys, versionHash, { fields, submissions, notices });
  const wire = (bytes: Uint8Array) => toBase64Url(bytes);
  const noticePages = notices.map((notice) => ({
    submissions: [],
    notices: [{ sealedStatement: wire(notice.sealedStatement) }],
  }));
  const submissionPages = Array.from({ length: Math.ceil(once.submissions.length / 40) }, (_, page) => ({
    submissions: once.submissions.slice(page * 40, page * 40 + 40).map((row) => ({
      ...row,
      ciphertext: wire(row.ciphertext),
      sealedStatement: wire(row.sealedStatement),
    })),
    notices: [],
  }));
  const pages = [...noticePages, ...submissionPages].map((page, index, list) => ({
    ...page,
    next: index + 1 < list.length ? `/list/${index + 1}` : null,
  }));
  const paged = { ...structuredClone(once), submissions: [], notices: [], nextPage: "/list/0" };
  /** A canvas that writes down every drawing call: each page drawn is the list of calls that drew it. */
  let drawn: string[] = [];
  const recordingCanvas: CanvasFactory = {
    create() {
      const calls: string[] = [];
      const context = new Proxy(
        { measureText: (text: string) => ({ width: measure(text) }) },
        {
          get: (target, key) =>
            key in target
              ? target[key as "measureText"]
              : (...args: unknown[]) => calls.push(`${String(key)}(${args.join()})`),
          set: (_target, key, value) => calls.push(`${String(key)}=${String(value)}`) > 0,
        },
      );
      return {
        context: context as never,
        pixels: () => {
          drawn.push(calls.splice(0).join("\n"));
          return { data: new Uint8ClampedArray(4), width: 1, height: 1 };
        },
        toPng: async () => new Blob(),
      };
    },
  };
  const openAndDraw = async (request: OpenRequest) => {
    drawn = [];
    const opened = await openRows(request, recordingCanvas);
    const { printed } = await drawnList(
      {
        type: "layout",
        day: "2026-11-01",
        title: "Árvores",
        recipient: "Câmara",
        summary: "Plantar árvores",
        sections: [],
        versionHashHex: toHex(versionHash),
        exportId: "lista",
        pattern: new Uint8Array(8),
      },
      recordingCanvas,
    );
    return { opened, printed, drawn };
  };
  const given = await openAndDraw(once);
  vi.stubGlobal("origin", "https://site.test");
  vi.stubGlobal(
    "fetch",
    async (url: URL) => new Response(JSON.stringify(pages[Number(url.pathname.split("/").at(-1))])),
  );
  try {
    const fetched = await openAndDraw(paged);
    expect(given.opened.setAside).toHaveLength(1);
    expect(given.opened.withdrawnCount).toBe(2);
    expect(given.drawn.length).toBeGreaterThan(3);
    expect(fetched).toEqual(given);
  } finally {
    vi.unstubAllGlobals();
  }
});
