// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { expect, type Download, type Page } from "@playwright/test";
import { createTranslator } from "@petitions/core/i18n";
import { readRasterPdf } from "../../apps/client/src/delivery/raster-pdf.ts";
import { test, addAuthenticator, copy, hook, messages, publishSimplePetition } from "./support.ts";

/** Publishes a petition and lays its list out on the delivery page; answers the petition's id. */
async function drawList(page: Page, slug: string): Promise<{ petitionId: string }> {
  await publishSimplePetition(page, slug, "Uma petição cuja lista segue por ligação");
  const doc = JSON.parse((await (await page.request.get(`/${slug}/documento.json`)).json()).document);
  await hook(page, "batch");
  await page.goto(`/autor/${doc.petitionId}/lista`);
  await page.click("#extract");
  await expect(page.locator("#pages img").first()).toBeVisible();
  return { petitionId: doc.petitionId };
}

/** A saved file's bytes, once `readRasterPdf` has read them back whole as a list this site writes. */
async function savedList(download: Download): Promise<Uint8Array> {
  const bytes = new Uint8Array(readFileSync((await download.path())!));
  async function* whole() {
    yield bytes;
  }
  let read = 0;
  for await (const piece of readRasterPdf(whole())) read += piece.length;
  expect(read).toBe(bytes.length);
  return bytes;
}

/** Shares the drawn list; answers its link once made. */
async function shareLink(page: Page): Promise<string> {
  await page.getByRole("button", { name: copy("delivery.share.make") }).click();
  const link = page.getByLabel(copy("delivery.share.made"));
  await expect(link).toBeFocused();
  return link.inputValue();
}

test("the author shares a drawn list as a link, sees it again after reloading, keeps it longer and deletes it", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT", permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  const authenticator = await addAuthenticator(context, page);
  const { petitionId } = await drawList(page, `lista-por-ligacao-${Date.now()}`);
  await expect(page.locator("#pdf-note")).toHaveText(copy("delivery.pdfNote"));

  await page.getByRole("button", { name: copy("delivery.share.make") }).click();
  const link = page.getByLabel(copy("delivery.share.made"));
  await expect(link).toBeFocused();
  const url = await link.inputValue();
  expect(url).toMatch(/\/l#[\w-]{22}$/);
  const details = await (await page.request.get(`/api/author/petitions/${petitionId}/author`)).json();
  const day = createTranslator("pt-PT", messages).day(details.sharedList.expiresOn);
  const linkStatus = page.getByText(copy("delivery.share.status", { day, count: 0, allowed: 10 }));
  await expect(linkStatus).toBeVisible();
  // The site holds the author's copy sealed, never the secret itself.
  expect(details.sharedList.authorLink).not.toContain(url.split("#")[1]);
  await expect(page.locator("#pdf-note")).toHaveText(copy("delivery.pdfNote.link"));
  await expect(page.locator("#download-pdf")).toBeVisible();
  await expect(page.locator("#raster-preview")).toBeVisible();
  await page.getByRole("button", { name: copy("share.copy") }).click();
  await expect(page.locator("#status")).toContainText(copy("share.copied"));
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  // Another list from the same opening is not offered: the site shares an opening once.
  await page.click("#extract");
  await expect(page.locator("#pages img").first()).toBeVisible();
  await expect(page.getByRole("button", { name: copy("delivery.share.make") })).toBeHidden();

  // This tab still holds the account open: the link shows again on request, without a prompt.
  authenticator.resetPrompts();
  await page.reload();
  await expect(linkStatus).toBeVisible();
  await expect(link).toBeHidden();
  await page.getByRole("button", { name: copy("delivery.share.show") }).click();
  await expect(link).toHaveValue(url);
  await expect(link).toBeFocused();
  expect(authenticator.total()).toBe(0);

  // A tab that holds nothing open shows it on request, after one passkey prompt.
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(linkStatus).toBeVisible();
  await expect(link).toBeHidden();
  await page.getByRole("button", { name: copy("delivery.share.show") }).click();
  await expect(link).toHaveValue(url);
  expect(authenticator.total()).toBe(1);

  await page.getByRole("button", { name: copy("delivery.share.extend") }).click();
  await expect(page.locator("#status")).toContainText(copy("manage.done"));
  await expect(linkStatus).toBeVisible();

  await page.getByRole("button", { name: copy("delivery.share.delete") }).click();
  await expect(linkStatus).toBeHidden();
  await expect(link).toBeHidden();
  const after = await (await page.request.get(`/api/author/petitions/${petitionId}/author`)).json();
  expect(after.sharedList).toBeNull();
  await context.close();
});

test("a part whose connection drops goes again with the same bytes; one that keeps dropping stops sharing, and trying again starts over under a new link", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await drawList(page, `lista-ligacao-interrompida-${Date.now()}`);
  const started: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/shared")) started.push(request.postDataJSON().fileId);
  });
  const sent: string[] = [];
  let drops = Infinity;
  await page.route("**/shared/parts/*", (route) => {
    sent.push(route.request().postDataBuffer()!.toString("base64"));
    return drops-- > 0 ? route.abort() : route.continue();
  });
  await page.getByRole("button", { name: copy("delivery.share.make") }).click();
  await expect(page.locator("#status")).toContainText(copy("delivery.share.stopped"));
  await expect(page.locator("#status")).toBeFocused();
  expect(sent).toHaveLength(3);
  expect(new Set(sent).size).toBe(1);
  sent.length = 0;
  drops = 1;
  await page.getByRole("button", { name: copy("sign.tryAgain") }).click();
  await expect(page.getByLabel(copy("delivery.share.made"))).toBeFocused();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
  expect(started).toHaveLength(2);
  expect(started[1]).not.toBe(started[0]);
  await context.close();
});

test("closing the list and signing out in another tab clear the revealed author link", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await drawList(page, `lista-fechada-${Date.now()}`);
  const url = await shareLink(page);
  const link = page.locator("#shared-list-link");
  await page.click("#close-list");
  await expect(link).toHaveValue("");
  await page.getByRole("button", { name: copy("delivery.share.show") }).click();
  await expect(link).toHaveValue(url);

  const other = await context.newPage();
  await other.goto("/conta");
  await Promise.all([other.waitForEvent("load"), other.click("#sign-out")]);
  await expect(link).toHaveValue("");
  await context.close();
});

test("cancelling while the last part is on its way makes no link", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await drawList(page, `lista-cancelada-no-fim-${Date.now()}`);
  let asked = false;
  let completions = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  page.on("request", (request) => {
    if (request.url().endsWith("/shared/complete")) completions++;
  });
  await page.route("**/shared/parts/*", async (route) => {
    asked = true;
    await released;
    await route.continue();
  });
  await page.getByRole("button", { name: copy("delivery.share.make") }).click();
  await expect.poll(() => asked).toBe(true);
  await page.click("#cancel-render");
  release();
  await expect(page.locator("#status")).toContainText(copy("delivery.cancelled").split("\n")[0]!);
  expect(completions).toBe(0);
  await expect(page.getByLabel(copy("delivery.share.made"))).toBeHidden();
  await context.close();
});

test("an answer to the upload's completion that is lost still gives the author the link, with no reload", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await drawList(page, `lista-resposta-perdida-${Date.now()}`);
  let lost = false;
  await page.route("**/shared/complete", async (route) => {
    if (lost) return route.continue();
    // The site completes the upload; its answer never arrives.
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: copy("delivery.share.make") }).click();
  const link = page.getByLabel(copy("delivery.share.made"));
  await expect(link).toBeFocused();
  expect(await link.inputValue()).toMatch(/\/l#[\w-]{22}$/);
  expect(lost).toBe(true);
  await context.close();
});

test("the author's download and the recipient's file, saved as it arrives, are both whole lists, and the link's secret never reaches the site", async ({
  browser,
}) => {
  const authorContext = await browser.newContext({ locale: "pt-PT" });
  const authorPage = await authorContext.newPage();
  await addAuthenticator(authorContext, authorPage);
  const { petitionId } = await drawList(authorPage, `lista-recebida-${Date.now()}`);
  const authorDownload = authorPage.waitForEvent("download");
  await authorPage.click("#download-pdf");
  await expect(authorPage.locator("#status")).toContainText(copy("delivery.received.saved"));
  await expect(authorPage.locator("#download-pdf")).toBeFocused();
  await savedList(await authorDownload);
  const url = await shareLink(authorPage);
  const secret = url.split("#")[1]!;

  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  const sent: string[] = [];
  // What travels: a fragment never does, so each address is taken without one.
  context.on("request", (request) =>
    sent.push(`${request.url().split("#")[0]} ${JSON.stringify(request.headers())} ${request.postData() ?? ""}`),
  );
  await page.goto(url);
  expect(page.url()).not.toContain("#");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: copy("delivery.received.save") }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe(copy("delivery.received.file"));
  await expect(page.locator("#status")).toContainText(copy("delivery.received.saved"));
  // The file the link holds was drawn again for it: what the note says is its own size.
  const received = await savedList(saved);
  const size = Math.ceil(received.length / 100_000) / 10;
  await expect(page.locator("#received-note")).toHaveText(copy("delivery.received.note", { size }));
  expect(sent.filter((request) => request.includes(secret))).toEqual([]);

  const details = await (await authorPage.request.get(`/api/author/petitions/${petitionId}/author`)).json();
  expect(details.sharedList.downloads).toBe(1);
  await context.close();
  await authorContext.close();
});

test("a part that fails to unlock cancels the recipient's download, and the page says so with attention on it", async ({
  browser,
}) => {
  const authorContext = await browser.newContext({ locale: "pt-PT" });
  const authorPage = await authorContext.newPage();
  await addAuthenticator(authorContext, authorPage);
  await drawList(authorPage, `lista-danificada-${Date.now()}`);
  const url = await shareLink(authorPage);

  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await context.route("**/api/shared/*/parts/*", async (route) => {
    const fetched = await route.fetch({
      headers: { ...route.request().headers(), "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
    });
    expect(fetched.ok()).toBe(true);
    const body = await fetched.body();
    body[body.length - 1] = body[body.length - 1]! ^ 1;
    await route.fulfill({ body, contentType: "application/octet-stream" });
  });
  await page.goto(url);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: copy("delivery.received.save") }).click();
  expect(await (await download).failure()).not.toBeNull();
  await expect(page.locator("#status")).toHaveText(copy("error.list-damaged"));
  await expect(page.locator("#status")).toBeFocused();
  await context.close();
  await authorContext.close();
});
