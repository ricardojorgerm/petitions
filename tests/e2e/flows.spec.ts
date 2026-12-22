// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import {
  test,
  signByEmailFirstTime,
  setLastIdentified,
  hook,
  VALID_CC,
  OTHER_CC,
  receivedCount,
  copy,
  confirmLinkFrom,
  expectSigningDone,
  newPerson,
  publishSimplePetition,
  type Person,
} from "./support.ts";

/** Accounts are made where they are needed: here, the editor's first step. */
async function createAccount(person: Person): Promise<string> {
  await person.page.goto("/criar");
  await person.page.click("#create-account");
  await expect(person.page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  const code = (await person.page.textContent("#recovery-code")) ?? "";
  // The security section of the account page.
  await person.page.goto("/conta#security");
  // Wait for the tab to store its unlock before navigating away.
  await expect(person.page.locator("#signed-in")).toBeVisible();
  return code;
}

async function fillSignerForm(page: Page, name: string, document: string): Promise<void> {
  await page.fill("#f-fullName", name);
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", document);
  if (!(await page.locator("#f-electoralLocation-parish").inputValue()))
    await pickArea(page, "f-electoralLocation", "110601");
  await page.check("#consent");
  await page.click("#continue");
  await expect(page.locator("#step-1")).toBeHidden();
}

async function pickArea(page: Page, prefix: string, code: string): Promise<void> {
  await page.selectOption(`#${prefix}-district`, code.slice(0, 2));
  await page.selectOption(`#${prefix}-municipality`, code.slice(0, 4));
  if (code.length === 6) await page.selectOption(`#${prefix}-parish`, code);
}

test.describe.serial("petition lifecycle in the browser", () => {
  let author: Person;
  let alice: Person;
  let bruno: Person;
  let slug = "";
  let petitionId = "";
  const parishName = "São Vicente";

  test.beforeAll(async ({ browser }) => {
    author = await newPerson(browser);
    alice = await newPerson(browser);
    bruno = await newPerson(browser);
  });

  test("the author writes, previews and publishes with one prompt", async () => {
    await createAccount(author);
    const page = author.page;
    await page.goto("/criar");
    await expect(page.locator("#editor")).toBeVisible();
    await page.fill("#title", "Pelo direito à habitação acessível em Lisboa");
    await page.fill("#summary", "Pedimos à Assembleia Municipal que aja já.");
    await page.locator(".section-title").first().fill("O pedido");
    await page
      .locator(".section-body")
      .first()
      .fill("Pedimos **habitação** acessível.\n\n- renda justa\n- casas vazias");
    await page.fill("#recipient", "Assembleia Municipal de Lisboa");
    if ((await page.locator("#translations-settings").getAttribute("open")) === null)
      await page.locator("#translations-settings > summary").click();
    await page.click("#add-translation");
    await page.locator(".translation-title").fill("Accessible housing in Lisbon");
    await page.locator(".translation-summary").fill("We ask the council to act.");
    await page.locator("#translations [data-section] input").fill("Our request");
    await page.locator("#translations [data-section] textarea").fill("Affordable housing.");
    await page.click("#editor-next");
    await page.fill("#thank-you", "Obrigado por apoiar este pedido.");
    await page.fill("#thank-you-en", "Thank you for supporting this request.");
    await page.fill("#slug", "habitacao-lisboa");
    // Signing here is with an account: the guest flow has its own spec.
    await page.uncheck("#guest-signatures");
    await page.click("#editor-next");
    const parishChoice = page.locator('input[name="field"][value="electoralLocation"]');
    await expect(parishChoice).not.toBeChecked();
    await parishChoice.check();
    await expect(page.locator('input[name="required"][value="electoralLocation"]')).not.toBeChecked();
    await page.selectOption("#area-collection", "municipality");
    await expect(page.locator("#area-target-parish")).toBeHidden();
    await page.selectOption("#area-collection", "parish");
    await expect(page.locator("#area-target-parish")).toBeVisible();
    await pickArea(page, "area-target", "1106");
    // Asking for one place makes the field required: the box is checked and locked, with a note saying why.
    const requiredBox = page.locator('input[name="required"][value="electoralLocation"]');
    await expect(requiredBox).toBeChecked();
    await expect(requiredBox).toBeDisabled();
    await expect(page.locator("#area-required-note")).toBeVisible();
    await page.click("#editor-next");
    await page.fill("#author-name", "Autora Exemplo");
    await page.fill("#author-handle", "p-habitacao-lisboa");
    await page.fill("#author-contact", "autora@example.test");
    await page.click("#preview");
    await page.click("#to-sign");
    await page.fill("#author-fullName", "Ricardo Autor");
    await page.fill("#author-identityDocument", VALID_CC);
    await pickArea(page, "author-electoralLocation", "110601");
    await expect(page.locator(".author-agreement-summary")).toContainText(copy("create.undertaking.summaryTitle"));
    await expect(page.locator(".author-agreement-summary")).toContainText("90 dias depois da entrega");
    await expect(page.locator("#undertaking-full")).toBeVisible();
    await expect(page.locator("#undertaking-full")).toContainText(
      "Quando recebo um pedido de retirada de consentimento",
    );
    expect(await page.locator("#undertaking-full").evaluate((node) => node.closest("details") === null)).toBe(true);
    expect(
      await page
        .locator("#undertaking-full")
        .evaluate((node) =>
          Boolean(
            node.compareDocumentPosition(document.getElementById("undertaking")!) & Node.DOCUMENT_POSITION_FOLLOWING,
          ),
        ),
    ).toBe(true);
    await page.check("#undertaking");
    author.authenticator.resetPrompts();
    await page.click("#publish");
    await page.waitForURL("**/habitacao-lisboa");
    expect(author.authenticator.total()).toBe(1);
    await expect(page.locator("h1")).toHaveText("Pelo direito à habitação acessível em Lisboa");
    // The counts are what the closed slots show, and say so: the author's own signature comes in
    // when this slot closes.
    await expect.poll(() => receivedCount(page)).toBe(0);
    await expect(page.locator("article")).toContainText("Última atualização às");
    slug = "habitacao-lisboa";
    await page.goto("/conta");
    const href = await page.locator('a[href^="/autor/"][href$="/lista"]').first().getAttribute("href");
    petitionId = href!.split("/")[2]!;
    // Author publication commits the text and its verification evidence immediately.
    // Signature counts still advance only after the public batch.
    await expect(page.locator("#petition-list")).toContainText(copy("account.petitions.intact"));
    // A check that cannot run (the document does not arrive) says nothing about the text.
    await page.route("**/documento.json", (route) => route.abort());
    const unread = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/documento.json"));
    await page.reload();
    await unread;
    await expect(page.locator("#petition-list")).toContainText(copy("account.petitions.manage"));
    await expect(page.locator("#petition-list")).not.toContainText(copy("account.petitions.notIntact"));
    await page.unroute("**/documento.json");
    await hook(page, "batch");
    await page.reload();
    await expect(page.locator("#petition-list")).toContainText(copy("account.petitions.intact"));
    await page.goto(`/${slug}`);
    await expect.poll(() => receivedCount(page)).toBe(1);
  });

  test("a first signature by email; the same account cannot sign twice, and says so after one prompt", async () => {
    const page = alice.page;
    await hook(page, "batch");
    await signByEmailFirstTime(page, slug, "Alice Silva", "alice@example.org", (signer) =>
      pickArea(signer, "f-electoralLocation", "110601"),
    );
    // Up to step 2 the page is the same for everyone, signed or not, and asks for no passkey.
    alice.authenticator.resetPrompts();
    await page.goto(`/${slug}/assinar`);
    await fillSignerForm(page, "Alice M. Silva", VALID_CC);
    await expect(page.locator("#step-2")).toBeVisible();
    expect(await page.locator("#step-3").isVisible()).toBe(false);
    expect(alice.authenticator.total()).toBe(0);
    // One prompt unlocks on the device; the account's own records say it signed. Nothing is sent.
    await page.click("#sign-in");
    await expect(page.locator("#done-message")).toContainText("Na sua conta, esta petição aparece como assinada a");
    expect(alice.authenticator.total()).toBe(1);
    await hook(page, "batch");
    await page.goto(`/${slug}`);
    await expect.poll(() => receivedCount(page)).toBe(2);
  });

  test("what an account signed is shown only after a fresh passkey prompt", async () => {
    const page = alice.page;
    alice.authenticator.resetPrompts();
    await page.goto("/conta#signatures");
    await expect(page.locator("#signed-in")).toBeVisible();
    await expect(page.locator("#signatures-actions")).toContainText(copy("account.signatures.show"));
    await expect(page.locator("#receipt-list")).not.toContainText("habitação");
    expect(alice.authenticator.total()).toBe(0);
    const paths: string[] = [];
    page.on("request", (request) => paths.push(new URL(request.url()).pathname));
    await page.click("#signatures-actions button");
    await expect(page.locator("#receipt-list")).toContainText("Pelo direito à habitação acessível em Lisboa");
    expect(alice.authenticator.total()).toBe(1);
    // The device holds the account: the prompt unlocks it here, and the site is not asked.
    expect(paths.filter((path) => path.startsWith("/api/auth/"))).toEqual([]);
    // The signature's slot closed when the last test counted it, so it is in the public log.
    await page.click("#receipt-list button.link");
    await expect(page.locator("#receipt-list")).toContainText(copy("account.signatures.verified"));
    // A log that cannot be read is said so, and the earlier result does not stand for it.
    await page.route("**/submissions-log*", (route) => route.abort());
    await page.click("#receipt-list button.link");
    await expect(page.locator("#receipt-list .error-text")).toBeVisible();
    await expect(page.locator("#receipt-list")).not.toContainText(copy("account.signatures.verified"));
    await page.unroute("**/submissions-log*");
  });

  test("a new signer creates an account with one prompt and finishes from the email link", async () => {
    const page = bruno.page;
    await page.goto(`/${slug}/assinar?text=en`);
    await page.fill("#f-fullName", "Bruno Costa");
    await page.fill("#f-identityDocument", OTHER_CC);
    await expect(page.locator("#f-electoralLocation")).toContainText("tem de estar inscrito em Lisboa");
    await pickArea(page, "f-electoralLocation", "110702");
    await page.check("#consent");
    await page.click("#continue");
    await expect(page.locator("#f-electoralLocation-parish")).toBeFocused();
    await expect(page.locator("#f-electoralLocation-status")).toContainText("não corresponde");
    await pickArea(page, "f-electoralLocation", "110667");
    await fillSignerForm(page, "Bruno Costa", OTHER_CC);
    bruno.authenticator.resetPrompts();
    await page.click("#create-account");
    await page.fill("#email", "bruno@example.org");
    const requests: { path: string; type: string }[] = [];
    const requestBodies: string[] = [];
    page.on("request", (request) => {
      requests.push({ path: new URL(request.url()).pathname, type: request.resourceType() });
      if (request.method() === "POST") requestBodies.push(request.postData() ?? "");
    });
    await page.click("#submit");
    await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
    expect(bruno.authenticator.total()).toBe(1);
    // The waiting view replaces the form in place: no page load follows the email request.
    expect(requests.filter((request) => request.type === "document")).toEqual([]);
    await expect(page).toHaveURL(new RegExp(`/${slug}/assinar\\?text=en$`));
    await expect(page.locator("#waiting")).toBeVisible();
    await expect(page.locator("#step-1")).toBeHidden();
    await expect(page.locator("#step-3")).toBeHidden();
    await expect(page.locator("#share-url")).toHaveValue(`${new URL(page.url()).origin}/${slug}`);
    // The QR code is drawn in this browser, by the share tools bundle loaded only on request.
    expect(requests.some((request) => request.path.startsWith("/static/build/share-tools-"))).toBe(false);
    // The QR button sits under "to print"; opening that starts loading the tools, which switch the button on.
    await page.click("#share-print > summary");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#share-qr")]);
    // A PNG anyone can open, print or send, named after the petition.
    expect(download.suggestedFilename()).toBe(`${slug}-qr.png`);
    const local = readFileSync((await download.path())!);
    expect(local.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(local.readUInt32BE(16)).toBe(1024);
    expect(requests.some((request) => request.path.startsWith("/static/build/share-tools-"))).toBe(true);
    expect(requests.filter((request) => request.path.includes("/partilhar"))).toEqual([]);
    // The public sharing page serves the same QR code as a cacheable PNG with the same name.
    const qr = await page.request.get(`/${slug}/partilhar/qr.png`);
    expect(qr.headers()["content-type"]).toBe("image/png");
    expect(qr.headers()["content-disposition"]).toBe(`attachment; filename="${slug}-qr.png"`);
    expect(qr.headers()["cache-control"]).toContain("max-age=");
    // The download carries its caption under the code; the bare square is a separate file.
    const body = await qr.body();
    expect(body.readUInt32BE(20)).toBeGreaterThan(body.readUInt32BE(16));
    const square = await (await page.request.get(`/${slug}/partilhar/qr-quadrado.png`)).body();
    expect(square.readUInt32BE(16)).toBe(square.readUInt32BE(20));
    expect(await page.locator("#share-url").inputValue()).not.toMatch(/pending|confirmar|#/);

    await hook(page, "batch");
    await hook(page, "advance?minutes=255");
    await hook(page, "tick");
    const emails = (await hook(page, "emails", "GET")) as { to: string; subject: string; text: string }[];
    const email = emails.find((message) => message.to === "bruno@example.org")!;
    expect(email.subject).toBe("Confirme a sua assinatura");
    for (const forbidden of ["habitação", "habitacao", slug, petitionId, "Lisboa", parishName])
      expect(`${email.subject} ${email.text}`).not.toContain(forbidden);
    const link = confirmLinkFrom(emails, "bruno@example.org");

    // A mail scanner fetching the link changes nothing: the fragment never reaches the site.
    expect((await page.request.get(link.split("#")[0]!)).status()).toBe(200);
    await page.goto(link);
    await expectSigningDone(page);
    expect(requestBodies.join(" ")).not.toContain(parishName);
    expect(requestBodies.join(" ")).not.toContain("electoralLocation");
    expect(bruno.authenticator.total()).toBe(1);
    await expect(page.locator("#author-thanks")).toContainText("Thank you for supporting this request.");
    await expect(page.locator("#author-thanks p").first()).toHaveAttribute("lang", "en");
    // Reopening the link after success (a fresh page load, as from the email): neutral message.
    await page.goto("/");
    await page.goto(link);
    await expect(page.locator("#status")).toContainText("este dispositivo não tem este pedido");
  });

  test("withdrawal with one prompt and the same answer for everyone, even while the petition is hidden", async () => {
    alice.authenticator.resetPrompts();
    // Hidden by moderation: its text is not served, and the signer may still withdraw.
    await hook(alice.page, `unpublish?slug=${slug}`);
    await alice.page.goto(`/${slug}/retirar`);
    // Away from any identified request (otherwise the same rules ask for an email first).
    await setLastIdentified(alice.page, Date.now() - 7 * 3_600_000);
    // A proof that outlasted its challenge is made again over a new one, and the person is told nothing.
    let refusals = 0;
    await alice.page.route("**/api/withdrawals", (route) =>
      refusals++ ? route.continue() : route.fulfill({ status: 400, json: { error: "challenge-invalid" } }),
    );
    await alice.page.click("#withdraw");
    await expect(alice.page.locator("#done-message")).toHaveText(copy("withdraw.received"));
    // The stale challenge's refusal, the site's request for a proof of work, and the withdrawal that carries it.
    expect(refusals).toBe(3);
    await alice.page.unroute("**/api/withdrawals");
    expect(alice.authenticator.total()).toBe(1);
    await hook(alice.page, `unpublish?slug=${slug}&action=republish`);
  });

  test("the author's signature opened the petition and cannot be withdrawn; the page says so (3.4)", async () => {
    const page = author.page;
    await page.goto(`/${slug}/assinar`);
    await page.fill("#f-fullName", "Ricardo Autor");
    await page.fill("#f-identityDocument", VALID_CC);
    await pickArea(page, "f-electoralLocation", "110601");
    await page.check("#consent");
    await page.click("#continue");
    author.authenticator.resetPrompts();
    const anonymousRequests: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") anonymousRequests.push(new URL(request.url()).pathname);
    });
    await page.click("#sign-in");
    await expect(page.locator("#done-message")).toContainText("Assinou esta petição quando a publicou");
    expect(anonymousRequests.filter((path) => path === "/api/submissions")).toEqual([]);
    expect(author.authenticator.total()).toBe(1);
    await page.goto(`/${slug}/retirar`);
    const paths: string[] = [];
    page.on("request", (request) => paths.push(new URL(request.url()).pathname));
    await page.click("#withdraw");
    await expect(page.locator("#status")).toContainText("a sua primeira assinatura não pode ser retirada");
    expect(paths.filter((path) => path.startsWith("/api/withdrawals"))).toEqual([]);
  });

  test("the author retrieves with one prompt and draws the list as images", async () => {
    const page = author.page;
    // The list holds what the closed slots show, so the withdrawal's slot closes first.
    await hook(page, "batch");
    await page.goto(`/autor/${petitionId}/lista`);
    author.authenticator.resetPrompts();
    // Column selection affects the output only.
    await page.uncheck('input[name="export-field"][value="identityDocument"]');
    await page.click("#extract");
    await expect(page.locator("#pages img").first()).toBeVisible({ timeout: 60_000 });
    expect(author.authenticator.total()).toBe(1);
    await expect(page.locator("#opened-summary")).toContainText("Assinaturas retiradas a pedido: 1");
    await expect(page.locator("#pages img")).toHaveCount(1);
    const [pdfDownload] = await Promise.all([page.waitForEvent("download"), page.click("#download-pdf")]);
    expect(pdfDownload.suggestedFilename()).toBe(`${slug}-1.pdf`);
    const pdfBytes = readFileSync((await pdfDownload.path())!);
    expect(pdfBytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdfBytes.subarray(-32).toString()).toContain("%%EOF");
    expect(author.authenticator.total()).toBe(1); // The PDF needs no further passkey or retrieval.
    const html = await page.content();
    for (const name of ["Alice", "Bruno Costa", "Ricardo Autor", VALID_CC]) expect(html).not.toContain(name);
    // Retrieval counts are public only after a committed batch, like other anonymous activity.
    await hook(page, "batch");
    await page.goto(`/${slug}`);
    await expect(page.locator("article")).toContainText(copy("petition.downloads", { count: 1 }));
    await expect(page.locator("article")).not.toContainText("Pedidos de retirada:");
    expect(await page.content()).not.toContain(parishName);
    const document = await page.request.get(`/${slug}/documento.json`);
    expect(document.ok()).toBe(true);
    expect(await document.text()).not.toContain(parishName);
    const published = JSON.parse((await document.json()).document);
    expect(published.signerFields).toContainEqual(
      expect.objectContaining({
        id: "electoralLocation",
        required: true,
        area: { catalog: "pt-caop-2025", level: "parish", requiredAreaCode: "1106" },
      }),
    );
    const retrievals = await page.request.get(`/api/petitions/${petitionId}/retrievals`);
    expect(retrievals.ok()).toBe(true);
    expect((await retrievals.json()).retrievals[0]).not.toHaveProperty("noticeCount");
  });
});

test("the signing form counts characters near a limit and says what breaks it, keeping everything typed or pasted", async ({
  browser,
}) => {
  const { page } = await newPerson(browser);
  const slug = `limites-${Date.now()}`;
  await publishSimplePetition(page, slug, "Uma petição com nomes compridos");
  await page.goto(`/${slug}/assinar`);
  const status = page.locator("#f-fullName-status");
  const name = "Diego María de la Concepción Juan Nepomuceno Estanislao de la Rivera y Barrientos Acosta y Rodríguez";
  await page.fill("#f-fullName", name.slice(0, 79));
  await expect(status).toHaveText("");
  await page.fill("#f-fullName", name);
  await expect(status).toHaveText(copy("create.counter", { count: 100, max: 100 }));
  const pasted = `${name} Picasso`;
  await page.fill("#f-fullName", pasted);
  await expect(page.locator("#f-fullName")).toHaveValue(pasted);
  await expect(status).toHaveText(copy("fields.tooLong", { count: pasted.length, max: 100 }));
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", "1234_5678");
  await expect(page.locator("#f-identityDocument-status")).toHaveText(copy("fields.documentCharacters"));
  await page.check("#consent");
  await page.click("#continue");
  await expect(page.locator("#step-1")).toBeVisible();
  await expect(status).toHaveText(copy("fields.tooLong", { count: pasted.length, max: 100 }));
  await page.context().close();
});
