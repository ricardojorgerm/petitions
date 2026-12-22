// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
import { build } from "esbuild";
import { test, addAuthenticator, copy, hook, messages, publishSimplePetition } from "./support.ts";
import type * as Drawing from "../../apps/client/src/delivery/draw.ts";
import type * as Renderer from "../../apps/client/src/workers/render-core.ts";
import type * as Crypto from "../../packages/crypto/src/index.ts";
import type * as Opening from "@petitions/crypto/open";
import type * as Records from "../../apps/client/src/protocol/record.ts";
import type * as Author from "../../apps/client/src/protocol/author.ts";
import type * as Statement from "../../packages/core/src/statement.ts";

import type * as Output from "../../apps/client/src/lib/delivery/raster-output.ts";
import { sharedListAllowance } from "@petitions/core";
import { CHARACTER_LIMITS, DOCUMENT_DETAIL_LIMIT } from "@petitions/core/field-model";
import { createTranslator } from "@petitions/core/i18n";
import { lockedBytes } from "@petitions/core/shared-lists";
import type * as Reading from "../../apps/client/test/delivery-reading.ts";
import type * as Rows from "../../apps/client/test/statements.ts";
import { labelKey, printsInFull } from "../../apps/client/test/delivery-reading.ts";
import { FIELDS, SIGNERS, WITHDRAWN, fieldsOf, labelOf, printedValue } from "../../apps/client/test/delivery-corpus.ts";

type TestApi = typeof Output & { createTranslator: typeof createTranslator } & typeof Drawing &
  typeof Renderer &
  typeof Crypto &
  typeof Opening &
  typeof Records &
  typeof Author &
  typeof Statement &
  typeof Reading &
  typeof Rows;
let bundle: string;
test.beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `import * as draw from './apps/client/src/delivery/draw.ts'; import * as render from './apps/client/src/workers/render-core.ts'; import * as crypto from './packages/crypto/src/index.ts'; import * as opening from './packages/crypto/src/primitives/open.ts'; import * as record from './apps/client/src/protocol/record.ts'; import * as author from './apps/client/src/protocol/author.ts'; import * as statement from './packages/core/src/statement.ts'; import {mountRasterOutput} from './apps/client/src/lib/delivery/raster-output.ts'; import {createTranslator} from '@petitions/core/i18n'; import * as reading from './apps/client/test/delivery-reading.ts'; import * as rows from './apps/client/test/statements.ts'; globalThis.auditRender = {...draw, ...render, ...crypto, ...opening, ...record, ...author, ...statement, ...reading, ...rows, mountRasterOutput, createTranslator};`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
  });
  bundle = result.outputFiles[0]!.text;
});

test("real lists in the shipped font: every datum in full inside its cell, no ink in the margins or between columns, a PDF of the pages drawn", async ({
  page,
}) => {
  // A page with no stylesheet: the list's font can come only from what the drawing code loads, as in its worker.
  await page.goto("/static/fonts/PublicSans-OFL.txt");
  await page.evaluate(bundle);
  const counts = [1, 2, 3, 6, FIELDS.length];
  const result = await page.evaluate(
    async ({ messages, fields, signers, withdrawn, counts }) => {
      const api = (globalThis as unknown as { auditRender: TestApi }).auditRender;
      // This test draws the list: the members' proof checks are stubs.
      api.useProofCheck(() => Promise.resolve(true));
      const keys = await api.generateKeyPair();
      const versionHash = api.randomBytes(32);
      const author = await api.authorRow(
        keys.publicKey,
        versionHash,
        { fullName: "Zélia Autora" },
        { receivedDay: "2026-10-20", exportNo: 1 },
      );
      const codes: string[] = [];
      const submissions = [];
      for (const entry of [...signers, ...withdrawn]) {
        const record = await api.sealSignerRecord(keys.publicKey, versionHash, entry.values);
        codes.push(api.formatReferenceCode(record.ciphertextHash));
        submissions.push({
          ciphertext: record.ciphertext,
          sealedStatement: await api.memberStatement(
            keys.publicKey,
            versionHash,
            api.toHex(record.ciphertextHash),
            entry.nullifier,
          ),
          receivedDay: "2026-11-02",
          exportNo: 1,
        });
      }
      const notices = await Promise.all(
        withdrawn.map(async (entry) => ({
          sealedStatement: await api.sealStatement(keys.publicKey, versionHash, {
            kind: "withdrawal",
            signer: "member",
            data: { challenge: api.toBase64Url(new Uint8Array(32)), proof: api.stubProof(entry.nullifier) },
          }),
        })),
      );
      const lists = [];
      for (const count of counts) {
        const pages: Reading.DrawnPage[] = [];
        const ink: string[] = [];
        const canvas: Renderer.CanvasFactory = {
          create(width, height) {
            const surface = new OffscreenCanvas(width, height);
            const target = surface.getContext("2d")!;
            const drawn: Reading.DrawnPage = { width, height, texts: [], rules: [] };
            return {
              context: width > 100 ? api.recording(target, drawn) : target,
              pixels: () => {
                const pixels = target.getImageData(0, 0, width, height);
                pages.push(structuredClone(drawn));
                ink.push(...api.strayInk(drawn, pixels, `${count} fields, page ${pages.length}`));
                drawn.texts = [];
                drawn.rules = [];
                return pixels;
              },
              toPng: () => surface.convertToBlob(),
            };
          },
        };
        await api.openRows(
          await api.openRequest(
            keys,
            versionHash,
            { fields, submissions: structuredClone(submissions), notices: structuredClone(notices), messages },
            author,
          ),
          canvas,
        );
        const fieldIds = fields.slice(0, count).map((field) => field.id);
        const rendered = await api.drawnList(
          {
            type: "layout",
            fieldIds,
            day: "2026-11-06",
            title: "Pela Vida Independente das Pessoas com Deficiência",
            recipient: "Presidente da Assembleia da República",
            summary: "Pedimos o direito à vida independente.",
            sections: [],
            versionHashHex: api.toHex(versionHash),
            exportId: "delivery-lists-browser",
            pattern: new Uint8Array(8).fill(0xa5),
          },
          canvas,
        );
        const { pageCount } = rendered;
        const pdf = new Uint8Array(await rendered.pdf.arrayBuffer());
        const read = api.readList(pages);
        lists.push({
          count,
          pageCount,
          drawn: pages.map(({ width, height }) => ({ width, height })),
          pdf: await api.pdfPageSizes(pdf),
          violations: read.violations,
          ink,
          rows: read.rows.map((row) => Object.fromEntries(row.cells)),
          text: pages.flatMap((drawnPage) => drawnPage.texts.map((text) => text.text)).join(" "),
          fonts: [...new Set(pages.flatMap((drawnPage) => drawnPage.texts.map((text) => text.font)))],
        });
      }
      const shipped = [...document.fonts].filter((face) => face.family.replace(/"/g, "") === "Public Sans");
      return { lists, codes, loaded: shipped.length > 0 && shipped.every((face) => face.status === "loaded") };
    },
    { messages, fields: FIELDS, signers: SIGNERS, withdrawn: WITHDRAWN, counts },
  );
  expect(result.loaded).toBe(true);
  for (const list of result.lists) {
    const form = `${list.count} fields`;
    expect(list.violations, form).toEqual([]);
    expect(list.ink, form).toEqual([]);
    expect(list.drawn, form).toHaveLength(list.pageCount);
    // Each PDF page is A4 the way its image was drawn: upright, or turned for a landscape page.
    expect(
      list.pdf.map((size) => [Math.round(size.width), Math.round(size.height)]),
      form,
    ).toEqual(list.drawn.map(({ width, height }) => (width > height ? [842, 595] : [595, 842])));
    for (const font of list.fonts) expect(font, form).toMatch(/^(italic )?(bold )?\d+px "?Public Sans"?,/);
    for (const [index, entry] of SIGNERS.entries()) {
      // Served in the corpus' order, after the author's row.
      const row = list.rows[index + 1];
      expect(row, `${form}: ${String(entry.values["fullName"])}`).toBeDefined();
      for (const field of fieldsOf(list.count)) {
        const printed = printedValue(field, entry.values, messages);
        const lines = row![labelKey(labelOf(field, "pt-PT", messages))];
        expect(lines && printsInFull(printed, lines), `${form}: ${printed} as ${String(lines)}`).toBe(true);
      }
      // A name in at most two lines, a document's short type and number on its first.
      const name = row![labelKey(labelOf(FIELDS[0]!, "pt-PT", messages))]!;
      expect(name.length, `${form}: ${String(entry.values["fullName"])}`).toBeLessThanOrEqual(2);
      if (list.count < 2) continue;
      const { type, number } = entry.values["identityDocument"] as { type: string; number: string };
      const line = `${messages[`pt.documents.${type}.short`]} ${number}`;
      expect(row![labelKey(labelOf(FIELDS[1]!, "pt-PT", messages))]![0]!.startsWith(line), `${form}: ${line}`).toBe(
        true,
      );
    }
    // No reference code is printed, a withdrawn signature's or any other.
    for (const code of result.codes) expect(list.text, form).not.toContain(code);
  }
});

test("cancelling a download, closing the list or signing out during one fails it, leaving no file that looks whole; one drawing runs at a time", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  // The file's second page is drawn only once the test lets it.
  await context.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    const gate = globalThis as { held?: () => void };
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      const send = () => (post as (...args: unknown[]) => void).call(this, message, ...rest);
      const { type, page } = (message ?? {}) as { type?: unknown; page?: unknown };
      if (type === "draw" && page === 1) gate.held = send;
      else send();
    };
  });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = `descarga-interrompida-${Date.now()}`;
  await publishSimplePetition(page, slug, "Uma petição cuja descarga é interrompida");
  const doc = JSON.parse((await (await page.request.get(`/${slug}/documento.json`)).json()).document);
  expect((await page.request.post(`/__test/review-fixture?petition=${doc.petitionId}`)).ok()).toBe(true);
  await hook(page, "batch");
  await page.goto(`/autor/${doc.petitionId}/lista`);
  const drawing = async () => {
    await page.click("#extract");
    await expect(page.locator("#pages img").first()).toBeVisible();
    await page.evaluate(() => delete (globalThis as { held?: () => void }).held);
    const download = page.waitForEvent("download");
    await page.click("#download-pdf");
    await page.waitForFunction(() => (globalThis as { held?: () => void }).held !== undefined);
    return download;
  };
  const release = () => page.evaluate(() => (globalThis as { held?: () => void }).held?.());

  let download = await drawing();
  // The second page is being drawn: progress says one is done.
  const [savingStart] = copy("delivery.received.saving", { done: 1, total: 0 }).split("/");
  await expect(page.locator("#render-label")).toContainText(savingStart!);
  await expect(page.locator("#extract")).toBeDisabled();
  await expect(page.locator("#download-pdf")).toBeDisabled();
  await page.click("#cancel-render");
  await release();
  expect(await (await download).failure()).not.toBeNull();
  await expect(page.locator("#status")).toContainText(copy("delivery.cancelled").split("\n")[0]!);
  await expect(page.locator("#download-pdf")).toBeFocused();
  await expect(page.locator("#close-list")).toBeVisible();

  download = await drawing();
  await page.click("#close-list");
  expect(await (await download).failure()).not.toBeNull();
  await expect(page.locator("#pages img")).toHaveCount(0);

  download = await drawing();
  const other = await context.newPage();
  await other.goto("/conta");
  await Promise.all([other.waitForEvent("load"), other.click("#sign-out")]);
  expect(await (await download).failure()).not.toBeNull();
  await expect(page.locator("#pages img")).toHaveCount(0);
  await context.close();
});

for (const prf of [true, false])
  test(`a list opens in a new tab with a passkey ${prf ? "with" : "without"} PRF`, async ({ browser }) => {
    const context = await browser.newContext({ locale: "pt-PT" });
    const page = await context.newPage();
    const authenticator = await addAuthenticator(context, page, { prf });
    const slug = `lista-novo-separador-${prf}-${Date.now()}`;
    await publishSimplePetition(page, slug, "Uma petição aberta noutro separador");
    const doc = JSON.parse((await (await page.request.get(`/${slug}/documento.json`)).json()).document);
    expect((await page.request.post(`/__test/review-fixture?petition=${doc.petitionId}`)).ok()).toBe(true);
    await hook(page, "batch");
    // A new tab holds no unlock of its own: the passkey prompt that binds the export opens the account too.
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`/autor/${doc.petitionId}/lista`);
    authenticator.resetPrompts();
    await page.click("#extract");
    await expect(page.locator("#pages img").first()).toBeVisible();
    await expect(page.locator("#status")).toContainText(copy("delivery.cover.included", { count: 3 }));
    expect(authenticator.total()).toBe(1);
    await context.close();
  });

test("a list that cannot be unlocked is not opened, and no retrieval is logged", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page, { prf: false });
  const slug = `lista-trancada-${Date.now()}`;
  await publishSimplePetition(page, slug, "Uma petição cuja conta não abre");
  const doc = JSON.parse((await (await page.request.get(`/${slug}/documento.json`)).json()).document);
  await hook(page, "batch");
  // Without PRF only this browser's copy of the key opens the account: a new tab, with that copy gone.
  await page.evaluate(async () => {
    sessionStorage.clear();
    for (const database of await indexedDB.databases()) indexedDB.deleteDatabase(database.name!);
  });
  await page.goto(`/autor/${doc.petitionId}/lista`);
  await page.click("#extract");
  await expect(page.locator("#status")).toHaveClass(/error/);
  await expect(page.locator("#pages img")).toHaveCount(0);
  const details = await (await page.request.get(`/api/author/petitions/${doc.petitionId}/author`)).json();
  expect(details.lastExportNo).toBe(0);
  await context.close();
});

test("signing out in another tab while the list is still opening stops it: nothing is drawn or offered", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = `lista-fechada-a-abrir-${Date.now()}`;
  await publishSimplePetition(page, slug, "Uma petição cuja lista é fechada enquanto abre");
  const doc = JSON.parse((await (await page.request.get(`/${slug}/documento.json`)).json()).document);
  await hook(page, "batch");
  // The rows, fetched while signed in, reach the worker only after the sign-out, as a slow answer would.
  let rowsFetched!: () => void;
  const fetched = new Promise<void>((resolve) => (rowsFetched = resolve));
  let signedOut!: () => void;
  const afterSignOut = new Promise<void>((resolve) => (signedOut = resolve));
  await context.route("**/api/author/exports/**", async (route) => {
    const response = await route.fetch();
    rowsFetched();
    await afterSignOut;
    await route.fulfill({ response });
  });
  await page.goto(`/autor/${doc.petitionId}/lista`);
  await page.click("#extract");
  await fetched;
  const other = await context.newPage();
  await other.goto("/conta");
  await Promise.all([other.waitForEvent("load"), other.click("#sign-out")]);
  signedOut();
  await expect(page.locator("#status")).toHaveClass(/error/);
  await expect(page.locator("#extract")).toBeEnabled();
  await expect(page.locator("#pages img")).toHaveCount(0);
  await expect(page.locator("#publish-count-box")).toBeHidden();
  await expect(page.locator("#close-list")).toBeHidden();
  await context.close();
});

test("the largest form with every field full of the densest characters draws a file within the size its upload is allowed", async ({
  page,
}) => {
  test.slow();
  await page.goto("/static/fonts/PublicSans-OFL.txt");
  await page.evaluate(bundle);
  const rows = 20;
  const full = (character: string): Record<string, unknown> =>
    Object.fromEntries(
      FIELDS.map((field) => {
        const limit = CHARACTER_LIMITS[field.type];
        const value = {
          identityDocument: {
            type: "other",
            number: "W".repeat(limit),
            typeName: character.repeat(DOCUMENT_DETAIL_LIMIT),
          },
          date: "2026-12-31",
          number: "8".repeat(limit),
          declaration: true,
        }[field.type as string];
        return [field.id, value ?? character.repeat(limit)];
      }),
    );
  for (const character of ["W", "@", "龘"]) {
    const texts = { title: character.repeat(200), recipient: character.repeat(100), summary: character.repeat(500) };
    const drawn = await page.evaluate(
      async ({ messages, fields, values, rows, texts }) => {
        const api = (globalThis as unknown as { auditRender: TestApi }).auditRender;
        api.useProofCheck(() => Promise.resolve(true));
        const keys = await api.generateKeyPair();
        const versionHash = api.randomBytes(32);
        const author = await api.authorRow(keys.publicKey, versionHash, values, {
          receivedDay: "2026-10-20",
          exportNo: 1,
        });
        const submissions = [];
        for (let index = 1; index < rows; index++) {
          const record = await api.sealSignerRecord(keys.publicKey, versionHash, values);
          submissions.push({
            ciphertext: record.ciphertext,
            sealedStatement: await api.memberStatement(
              keys.publicKey,
              versionHash,
              api.toHex(record.ciphertextHash),
              String(100 + index),
            ),
            receivedDay: "2026-11-02",
            exportNo: 1,
          });
        }
        const canvas: Renderer.CanvasFactory = {
          create(width, height) {
            const surface = new OffscreenCanvas(width, height);
            const context = surface.getContext("2d")!;
            return {
              context,
              pixels: () => context.getImageData(0, 0, width, height),
              toPng: () => surface.convertToBlob(),
            };
          },
        };
        const opened = await api.openRows(
          await api.openRequest(keys, versionHash, { fields, submissions, messages }, author),
          canvas,
        );
        const list = await api.drawnList(
          {
            type: "layout",
            fieldIds: fields.map((field) => field.id),
            day: "2026-11-06",
            ...texts,
            sections: [],
            versionHashHex: api.toHex(versionHash),
            exportId: "densest-list",
            pattern: new Uint8Array(8).fill(0xa5),
          },
          canvas,
        );
        return { opened: opened.opened, setAside: opened.setAside.length, pdfBytes: list.pdf.size };
      },
      { messages, fields: FIELDS, values: full(character), rows, texts },
    );
    expect(drawn, character).toMatchObject({ opened: rows, setAside: 0 });
    const allowed = sharedListAllowance(rows, Object.values(texts).join(""), FIELDS);
    expect(lockedBytes(drawn.pdfBytes), `${character}: ${drawn.pdfBytes} bytes drawn`).toBeLessThanOrEqual(allowed);
  }
});
