// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import site from "../../config/site.example.ts";
import {
  test,
  addAuthenticator,
  hook,
  newPerson,
  publishSimplePetition,
  reviewForPublish,
  serverNow,
  signByEmailFirstTime,
  VALID_CC,
  receivedCount,
  copy,
} from "./support.ts";

test("private author journey: direct setup, saved drafts, undo, translations and exact publish retry", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" }),
    page = await context.newPage();
  await addAuthenticator(context, page);
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page).toHaveURL(/\/criar$/);
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  await expect(page.locator("#editor")).not.toBeVisible();
  await page.check("#recovery-saved");
  await page.click("#begin");
  await page.fill("#title", "Uma petição com rascunho seguro");
  await page.fill("#summary", "Queremos melhorar a vida no bairro.");
  await page.locator(".section-title").first().fill("O pedido");
  await page.locator(".section-body").first().fill("Mais árvores e sombra.");
  await page.fill("#recipient", "Câmara Municipal de Lisboa");
  await page.click("#add-section");
  await page.locator(".section-title").nth(1).fill("O pedido");
  await page.locator(".section-body").nth(1).fill("Manutenção garantida.");
  await page.locator(".section-remove").last().click();
  await expect(page.locator(".section")).toHaveCount(1);
  await page.locator("#undo").focus();
  await page.locator("#undo").press("Enter");
  await expect(page.locator(".section")).toHaveCount(2);
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  const draftURL = page.url();
  await page.reload();
  await expect(page.locator("#title")).toHaveValue("Uma petição com rascunho seguro");
  await context.setOffline(true);
  await page.fill("#summary", "Alteração guardada sem ligação.");
  await expect(page.locator("#draft-status")).toContainText(copy("create.local"));
  await expect.poll(() => page.evaluate(async () => Boolean(await caches.match("/criar")))).toBe(true);
  await page.reload();
  await expect(page.locator("#summary")).toHaveValue("Alteração guardada sem ligação.");
  await context.setOffline(false);
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  await page.goto("/ajuda");
  await expect(page.locator("h1")).toHaveText(copy("help.title"));
  await page.goto(draftURL);
  await expect(page.locator("#summary")).toHaveValue("Alteração guardada sem ligação.");
  if ((await page.locator("#translations-settings").getAttribute("open")) === null)
    await page.locator("#translations-settings > summary").click();
  await page.click("#add-translation");
  await page.locator(".translation-title").fill("A petition with a safe draft");
  await page.locator(".translation-summary").fill("We want a better neighbourhood.");
  const translated = page.locator("#translations [data-section]");
  await translated.nth(0).locator("input").fill("Our request");
  await translated.nth(0).locator("textarea").fill("More trees.");
  await translated.nth(1).locator("input").fill("Our request");
  await translated.nth(1).locator("textarea").fill("Maintain the trees.");
  await page.click("#editor-next");
  await page.check("#reopen-allowed");
  const slug = `ux-safe-${Date.now()}`;
  await reviewForPublish(page, slug, "Autora do Bairro");
  await page.click("#editor-back");
  await page.click("#editor-back");
  await page.click("#editor-back");
  await page.click("#add-custom");
  await page.locator('#custom-fields input[type="text"]').last().fill("Bairro");
  await page.click("#editor-next");
  await page.click("#preview");
  await expect.poll(() => receivedCount(page)).toBe(0);
  await expect(page.locator("#review-url")).toContainText(`/${slug}`);
  await expect(page.locator("#review-document a.button")).toHaveCount(0);
  // The review page has no form to fill; signing comes on the next page.
  await expect(page.locator("#author-fields")).toBeHidden();
  await page.click("#to-sign");
  await page.fill("#author-fullName", "Autora Exemplo");
  await page.fill("#author-identityDocument", VALID_CC);
  const beforeLanguage = page.url();
  await page.locator(".footer-languages").getByRole("link", { name: "English", exact: true }).click();
  await expect(page).toHaveURL(/step=6/);
  await expect(page.locator('[data-step="6"]')).toBeVisible();
  await expect(page.locator("#author-fullName")).toHaveValue("Autora Exemplo");
  expect(new URL(page.url()).searchParams.get("draft")).toBe(new URL(beforeLanguage).searchParams.get("draft"));
  await page.locator(".footer-languages").getByRole("link", { name: "Português", exact: true }).click();
  await expect(page.locator('[data-step="6"]')).toBeVisible();
  await page.check("#undertaking");
  await page.route("**/api/author/petitions", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.click("#publish");
  // The "may have been completed" notice shows as soon as the request is prepared; wait for the lost answer.
  await expect(page.locator("#status")).toContainText(copy("create.publishUnknown"));
  await expect(page.locator("#status")).toContainText(copy("error.network"));
  await page.unroute("**/api/author/petitions");
  await page.click("#publish");
  await page.waitForURL(`**/${slug}`);
  // The author's own signature counts once its slot closes.
  await hook(page, "batch");
  await page.reload();
  await expect.poll(() => receivedCount(page)).toBe(1);
  const authorLink = page.getByRole("link", { name: copy("petition.authorContact"), exact: true });
  await expect(authorLink).toHaveAttribute("href", `/${slug}/autor`);
  expect(await page.content()).not.toContain("autora@example.test");
  await authorLink.click();
  expect(await page.content()).not.toContain("autora@example.test");
  // The page's script does the proof of work, then lets the button be pressed.
  const show = page.getByRole("button", { name: copy("contact.show") });
  await expect(show).toBeEnabled({ timeout: 2000 });
  await show.click();
  await expect(page.getByRole("link", { name: /Abrir contacto/ })).toHaveAttribute(
    "href",
    "mailto:autora@example.test",
  );
  const json = await page.request.get(`/${slug}/documento.json`);
  const published = await json.json();
  published.document = JSON.parse(published.document);
  expect(published.document.schema).toBe("petitions/petition-document/v2");
  expect(published.document).not.toHaveProperty("contactOpening");
  expect(published.document.authorDetails).not.toHaveProperty("contact");
  expect(published.document.reopenAllowed).toBe(true);
  const custom = published.document.signerFields.find(
    (field: { label?: Record<string, string> }) => field.label?.["pt-PT"] === "Bairro",
  );
  expect(custom.id).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
  // Every text language here is also a website language, so the website switch is the only language
  // choice: there is no separate text switch, and a stale ?text= is ignored.
  await page.goto(`/${slug}?text=en`);
  await expect(page.locator("h1")).toHaveText("Uma petição com rascunho seguro");
  await expect(page.locator(".petition-languages")).toHaveCount(0);
  expect(await page.locator(".petition-heading").evaluate((node) => node.nextElementSibling?.className)).toBe(
    "petition-summary",
  );
  await expect(page.locator(".petition-text > .section-label")).toHaveCount(0);
  // The website language is a compact switch in the header (in the menu on phones) and a list in the footer.
  // The header offers only the operator's menu languages (the page is read in one of them); the footer lists all.
  await expect(page.locator(".header-languages [hreflang]")).toHaveCount(
    (site.site.menuLocales ?? site.site.locales).length,
  );
  await expect(page.locator(".footer-languages a")).toHaveCount(site.site.locales.length);
  for (const width of [320, 390, 1100]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.locator(".footer-languages").getByRole("link", { name: "English", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("h1")).toHaveText("A petition with a safe draft");
  await expect(page.locator("article")).toContainText("reference text");
  await page.locator(".footer-languages").getByRole("link", { name: "Português", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-PT");
  await expect(page.locator("h1")).toHaveText("Uma petição com rascunho seguro");
  await expect(page.locator("article")).not.toContainText("Texto de referência:");
  const noScript = await browser.newContext({ javaScriptEnabled: false, locale: "pt-PT" });
  const reading = await noScript.newPage();
  await reading.goto(`/${slug}?lang=pt-PT&text=en`);
  await expect(reading.locator("h1")).toHaveText("Uma petição com rascunho seguro");
  await reading.locator(".footer-languages").getByRole("link", { name: "English", exact: true }).click();
  await expect(reading.locator("html")).toHaveAttribute("lang", "en");
  await expect(reading.locator("h1")).toHaveText("A petition with a safe draft");
  await noScript.close();
  // Profile controls must wait for the account answer, even on a slow connection.
  let releaseAccount!: () => void;
  const accountReady = new Promise<void>((resolve) => (releaseAccount = resolve));
  await page.route("**/api/account", async (route) => {
    await accountReady;
    await route.continue();
  });
  // The editor created the public profile while publishing; changing it now leaves the petition as signed.
  await page.goto("/conta#perfil");
  await expect(page.locator("#profile-edit")).toBeDisabled();
  releaseAccount();
  await page.click("#profile-edit");
  await page.unroute("**/api/account");
  await expect(page.locator("#profile-name")).toHaveValue("Autora do Bairro");
  await page.fill("#profile-name", "Outro nome do perfil");
  await page.fill("#profile-contact", "");
  expect(await page.locator('label[for="profile-handle"]').evaluate((e) => e.nextElementSibling?.id)).toBe(
    "profile-handle-help",
  );
  await page.click("#profile-form button[type=submit]");
  await expect(page.locator("#profile-contact")).toBeFocused();
  expect((await (await page.request.get("/api/account")).json()).profile.displayName).toBe("Autora do Bairro");
  await page.fill("#profile-contact", "perfil@example.test");
  await page.click("#profile-form button[type=submit]");
  await expect(page.locator("#status")).toContainText(copy("account.profile.saved"));
  await page.goto("/conta#delete");
  await expect(page.locator("#delete")).toContainText("Se criou petições");
  await expect(page.locator("#delete")).toContainText("Se assinou petições");
  await page.goto(`/${slug}`);
  await expect(page.locator("article")).toContainText("Autora do Bairro");
  await expect(page.locator("article")).not.toContainText("Outro nome do perfil");
  await context.close();
});

test("translations can be in any listed language, and an author deletes drafts they no longer want", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" }),
    page = await context.newPage();
  await addAuthenticator(context, page);
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).not.toBeEmpty();
  await page.check("#recovery-saved");
  await page.click("#begin");
  await page.fill("#title", "Rascunho para apagar");
  // The site's other language comes first; the reference language is never offered.
  if ((await page.locator("#translations-settings").getAttribute("open")) === null)
    await page.locator("#translations-settings > summary").click();
  const picker = page.locator("#translation-language");
  await expect(picker.locator("optgroup").first()).toHaveAttribute("label", copy("create.translation.siteLanguages"));
  await expect(picker).toHaveValue("en");
  await expect(picker.locator('option[value="pt-PT"]')).toHaveCount(0);
  await page.click("#add-translation");
  await expect(page.locator('#translations [data-language="en"] legend')).toHaveText("inglês");
  // Use every remaining interface language before checking that only the wider language group remains.
  for (const locale of site.site.locales.filter((locale) => locale !== "pt-PT" && locale !== "en")) {
    await picker.selectOption(locale);
    await page.click("#add-translation");
    await expect(picker.locator(`option[value="${locale}"]`)).toHaveCount(0);
  }
  // With every site language used, other languages remain available.
  await expect(picker.locator("optgroup")).toHaveCount(1);
  await expect(page.locator("#add-translation")).toBeEnabled();
  await picker.selectOption("uk");
  await page.click("#add-translation");
  await expect(page.locator('#translations [data-language="uk"] legend')).toHaveText("ucraniano");
  await expect(picker.locator('option[value="uk"]')).toHaveCount(0);
  await page
    .locator('#translations [data-language="uk"]')
    .getByRole("button", { name: copy("create.translation.remove") })
    .click();
  await expect(picker.locator('option[value="uk"]')).toHaveCount(1);
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));

  await page.click("#choose-draft");
  await page.click("#new-draft");
  await page.fill("#title", "Rascunho para manter");
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  await page.click("#choose-draft");
  const list = page.locator("#draft-list");
  await expect(list).toContainText("Rascunho para apagar");
  page.once("dialog", (dialog) => void dialog.accept());
  await list
    .getByRole("button", { name: "Apagar este rascunho e todas as cópias — Rascunho para apagar" })
    .first()
    .click();
  await expect(page.locator("#status")).toHaveText(copy("create.draft.deleted"));
  await expect(list).not.toContainText("Rascunho para apagar");
  await expect(list).toContainText("Rascunho para manter");
  // Gone from the account too, not only from this browser.
  const ids = (await (await page.request.get("/api/account/blobs/draft")).json()) as { ids: string[] };
  expect(ids.ids).toHaveLength(1);
  await page.reload();
  await expect(list).not.toContainText("Rascunho para apagar");
  await context.close();
});

test("a second tab preserves its conflicting copy and can save it as a separate petition", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" }),
    page = await context.newPage();
  await addAuthenticator(context, page);
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).not.toBeEmpty();
  await page.check("#recovery-saved");
  await page.click("#begin");
  await page.fill("#title", "Primeira versão do rascunho");
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  const original = page.url();
  const popupPromise = page.waitForEvent("popup");
  await page.evaluate(() => window.open(location.href));
  const other = await popupPromise;
  await expect(other.locator("#editor")).toBeVisible();
  await expect(other.locator("#title")).toHaveValue("Primeira versão do rascunho");
  await page.fill("#title", "A primeira janela guardou");
  await page.click("#save-draft");
  await expect(page.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  await other.fill("#title", "A segunda janela preserva esta versão");
  await other.click("#save-draft");
  await expect(other.locator("#draft-status")).toContainText("Existe outra versão");
  await expect(other.locator("#copy-draft")).toBeVisible();
  await other.click("#copy-draft");
  await expect(other.locator("#draft-status")).toContainText(copy("create.draftSaved"));
  expect(other.url()).not.toBe(original);
  await expect(other.locator("#title")).toHaveValue("A segunda janela preserva esta versão");
  await context.close();
});

test("one opening draws a list and more, its count can be published, and a later opening lists every signature again", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT", viewport: { width: 360, height: 800 } }),
    page = await context.newPage();
  const authenticator = await addAuthenticator(context, page);
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).not.toBeEmpty();
  await page.check("#recovery-saved");
  await page.click("#begin");
  await page.fill("#title", "Uma petição para testar a entrega");
  await page.fill("#summary", "Uma demonstração da lista de entrega.");
  await page.locator(".section-title").fill("O pedido");
  await page.locator(".section-body").fill("Mais espaços verdes.");
  await page.fill("#recipient", "Câmara Municipal");
  const slug = `ux-delivery-${Date.now()}`;
  await reviewForPublish(page, slug);
  await page.fill("#author-fullName", "Autora Exemplo");
  await page.fill("#author-identityDocument", VALID_CC);
  await page.check("#undertaking");
  await page.click("#publish");
  await page.waitForURL(`**/${slug}`);
  const json = await (await page.request.get(`/${slug}/documento.json`)).json(),
    doc = JSON.parse(json.document);
  expect((await page.request.post(`/__test/review-fixture?petition=${doc.petitionId}`)).ok()).toBe(true);
  // A retrieval exports what the public log shows: the fixture's slot closes first.
  await hook(page, "batch");
  const url = `/autor/${doc.petitionId}/lista`;
  await page.goto(url);
  await expect(page.locator("#export-form")).toContainText(copy("delivery.duplicates"));
  authenticator.resetPrompts();
  await page.click("#extract");
  await expect(page.locator("#pages img").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The author's signature and the fixture's two, one account's repeats both on the list.
  await expect(page.locator("#status")).toContainText(copy("delivery.cover.included", { count: 3 }));
  await page.locator("#publish-count-box summary").click();
  page.once("dialog", (dialog) => dialog.accept());
  const reportRequest = page.waitForRequest(
    (request) => request.url().endsWith("/reviewed-count") && request.method() === "POST",
  );
  await page.click("#publish-count");
  const report = (await reportRequest).postDataJSON();
  expect(Object.keys(report).sort()).toEqual(["assertion", "count", "nonce"]);
  expect(report.count).toBe(3);
  await expect(page.locator("#status")).toContainText(copy("manage.done"));
  expect(await (await page.request.get(`/${slug}`)).text()).toContain("O autor declara ter entregue");
  // The list stays open: another list needs no passkey and no new retrieval, until the author closes it.
  const prompts = authenticator.total();
  await page.click("#extract");
  await expect(page.locator("#status")).toContainText(copy("delivery.cover.included", { count: 3 }));
  expect(authenticator.total()).toBe(prompts);
  await page.click("#close-list");
  await expect(page.locator("#close-list")).toBeHidden();

  // Two more signatures: the next list holds every signature, the earlier ones too, and its count can be published.
  expect((await page.request.post(`/__test/review-fixture?petition=${doc.petitionId}`)).ok()).toBe(true);
  await hook(page, "batch");
  await page.goto(url);
  await page.click("#extract");
  await expect(page.locator("#pages img").first()).toBeVisible();
  await expect(page.locator("#status")).toContainText(copy("delivery.cover.included", { count: 5 }));
  await expect(page.locator("#publish-count-box")).toBeVisible();
  await context.close();
});

test("author updates, delivery date, petition-page update tool, and support badge PNG", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = "public-update-browser";
  await publishSimplePetition(page, slug, "Uma petição com novidades");
  await hook(page, "batch");
  const published = await (await page.request.get(`/${slug}/documento.json`)).json();
  const id = published.petitionId;

  // A signer's support badge, offered once the signature is confirmed, saves as a real PNG.
  const signer = await newPerson(browser);
  await signByEmailFirstTime(signer.page, slug, "Pessoa Fictícia", "support-badge@example.test");
  await signer.page.click("#share-badge > summary");
  await signer.page.fill("#badge-reason", "Quero chegar a casa em segurança.");
  await signer.page.selectOption("#badge-palette", "dark");
  await signer.page.selectOption("#badge-shape", "card");
  const download = signer.page.waitForEvent("download");
  await signer.page.click("#badge-save");
  expect(
    readFileSync((await (await download).path())!)
      .subarray(0, 8)
      .toString("hex"),
  ).toBe("89504e470d0a1a0a");
  await signer.context.close();

  // Author posts from the petition page's own tools, then manages updates and delivery date.
  await page.goto(`/${slug}`);
  await page.getByRole("button", { name: copy("authorTools.update"), exact: true }).click();
  await page.fill("#update-title", "Resposta da Câmara");
  await page.fill("#update-body", "A Câmara vai analisar a proposta.");
  await page.check("#update-public");
  await page.click("#publish-update");
  await expect(page.locator("#author-tools-status")).toContainText(copy("authorTools.updatePublished"));

  await page.goto(`/autor/${id}/gerir`);
  await expect(page.locator("#author-updates article")).toHaveCount(1);
  await page.selectOption("#update-type", "outcome");
  await page.selectOption("#update-outcome", "partial");
  await page.fill("#update-title", "Uma parte do pedido foi aceite");
  await page.fill("#update-body", "O horário será alargado ao sábado.");
  await page.check("#update-public");
  // Saved update still reports saved even when the follow-up list reload fails.
  let blockedReload = false;
  await page.route(`**/api/author/petitions/${id}/author`, (route) => {
    if (blockedReload) return route.continue();
    blockedReload = true;
    return route.abort();
  });
  await page.click("#publish-update");
  await expect(page.locator("#status")).toContainText(copy("updates.saved"));
  await page.unroute(`**/api/author/petitions/${id}/author`);

  await page.goto(`/${slug}`);
  await expect(page.locator(".petition-updates > .public-update")).toContainText(copy("updates.outcome.partial"));
  await expect(page.locator(".petition-text")).not.toContainText("O horário será alargado");
  expect((await (await page.request.get(`/${slug}/documento.json`)).json()).versionHash).toBe(published.versionHash);

  await page.goto(`/autor/${id}/gerir`);
  const latest = page.locator("#author-updates article").first();
  await latest.locator("summary").click();
  await latest.locator('input[type="checkbox"]').check();
  await latest.getByRole("button", { name: copy("updates.remove"), exact: true }).click();
  await expect(page.locator("#author-updates article")).toHaveCount(1);

  await page.click("#close-now");
  await expect(page.locator("#status")).toContainText(copy("manage.done"));
  await hook(page, "batch");
  await page.reload();
  await page.fill("#delivered-on", new Date(await serverNow(page)).toISOString().slice(0, 10));
  await page.locator("#delivery-form button").click();
  await expect(page.locator("#status")).toContainText(copy("manage.done"));
  await hook(page, "batch");
  await page.goto(`/${slug}`);
  await page.locator("#transparencia > summary").click();
  await expect(page.locator("#transparencia")).toContainText(copy("history.recordDelivery"));
  await context.close();
});

test("a module's own code reaches signed-in pages and an author's own petition, never a visitor's", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" }),
    page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = "own-petition-browser";
  await publishSimplePetition(page, slug, "Uma petição com um módulo");
  await page.request.post("/__test/module", { data: { on: true } });
  try {
    for (const path of [`/${slug}`, "/conta"]) {
      await page.goto(path);
      await expect(page.locator("html"), path).toHaveAttribute("data-module", /^p-/);
    }
    const visitor = await browser.newContext({ locale: "pt-PT" });
    const other = await visitor.newPage();
    const asked: string[] = [];
    other.on("request", (request) => asked.push(new URL(request.url()).pathname));
    for (const path of [`/${slug}`, `/${slug}/assinar`, "/conta", "/criar"])
      await other.goto(path, { waitUntil: "networkidle" });
    expect(asked.filter((path) => /extensions|module\.js/.test(path))).toEqual([]);
    await visitor.close();
  } finally {
    await page.request.post("/__test/module", { data: { on: false } });
  }
  await context.close();
});
