// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { createHash } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import {
  test,
  reviewForPublish,
  hook,
  VALID_CC,
  receivedCount,
  copy,
  type SentEmail,
  confirmLinkFrom,
  expectSigningDone,
  newPerson,
} from "./support.ts";

async function publishPetition(page: Page, slug: string): Promise<void> {
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  await page.check("#recovery-saved");
  await page.click("#begin");
  await expect(page.locator("#editor")).toBeVisible();
  await page.fill("#title", "Por mais árvores na Avenida da Liberdade");
  await page.fill("#summary", "Pedimos à Câmara que plante mais árvores.");
  await page.locator(".section-title").first().fill("O pedido");
  await page.locator(".section-body").first().fill("Plantar árvores.");
  await page.fill("#recipient", "Câmara Municipal de Lisboa");
  await reviewForPublish(page, slug);
  await page.fill("#author-fullName", "Teresa Autora");
  await page.fill("#author-identityDocument", VALID_CC);
  await page.check("#undertaking");
  await page.click("#publish");
  await page.waitForURL(`**/${slug}`);
}

async function signByEmail(page: Page, slug: string, name: string, email: string): Promise<void> {
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", name);
  await page.fill("#f-identityDocument", VALID_CC);
  await page.check("#consent");
  await page.click("#continue");
  await expect(page.locator("#step-2")).toBeVisible();
  await page.click("#sign-in");
  await page.fill("#email", email);
  await page.click("#submit");
  await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
}

async function openLatestLink(page: Page, email: string): Promise<void> {
  await hook(page, "advance?minutes=255");
  await hook(page, "tick");
  const emails = (await hook(page, "emails", "GET")) as SentEmail[];
  await page.goto(confirmLinkFrom(emails, email));
  await expectSigningDone(page, 300_000);
}

test.describe.serial("privacy properties in the browser", () => {
  const slug = "arvores-avenida";

  test("a returning signer uses the email route with one prompt; a passkey without PRF still signs", async ({
    browser,
  }) => {
    const author = await newPerson(browser);
    await publishPetition(author.page, slug);

    const carla = await newPerson(browser);
    await carla.page.goto("/criar");
    await carla.page.click("#create-account");
    await expect(carla.page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);

    const noPrf = await newPerson(browser, { prf: false });
    await noPrf.page.goto("/criar");
    await noPrf.page.click("#create-account");
    await expect(noPrf.page.locator("#status")).toContainText(
      "não permite abrir os seus dados trancados noutro dispositivo",
    );
    await hook(carla.page, "batch");

    carla.authenticator.resetPrompts();
    await signByEmail(carla.page, slug, "Carla Dias", "carla@example.org");
    expect(carla.authenticator.total()).toBe(1);
    await openLatestLink(carla.page, "carla@example.org");
    expect(carla.authenticator.total()).toBe(1);

    await signByEmail(noPrf.page, slug, "Duarte Sem Prf", "duarte@example.org");
    await openLatestLink(noPrf.page, "duarte@example.org");
    await hook(carla.page, "batch");
    await carla.page.goto(`/${slug}`);
    await expect.poll(() => receivedCount(carla.page)).toBe(3);
  });

  test("the database holds no signer plaintext, no document numbers and no hashes of them", async ({ page }) => {
    const dump = JSON.stringify(await hook(page, "dump", "GET"));
    const values = [
      "Carla Dias",
      "Duarte Sem Prf",
      "Teresa Autora",
      "Alice Silva",
      "Bruno Costa",
      VALID_CC,
      "987654321ZZ1",
    ];
    for (const value of values) {
      expect(dump).not.toContain(value);
      for (const variant of [value, value.toLowerCase()]) {
        const digest = createHash("sha256").update(variant).digest();
        expect(dump).not.toContain(digest.toString("hex"));
        expect(dump).not.toContain(digest.toString("base64url"));
      }
    }
    // Emails exist only inside the sealed, short-lived queue (sent and deleted here) or as keyed MACs.
    expect(dump).not.toContain("carla@example.org");
    const parsed = JSON.parse(dump) as Record<string, Record<string, unknown>[]>;
    expect(Object.keys(parsed["submissions"]![0]!).sort()).toEqual(
      [
        "ciphertext",
        // The sealed record's own hash, computed by the database from the column above.
        "ciphertextHash",
        "exportNo",
        "id",
        "petitionId",
        "receivedDay",
        "sealedStatement",
        "submissionHash",
        "versionHash",
      ].sort(),
    );
  });
});

test("an emailed withdrawal link leaves the address bar and history before the device store answers", async ({
  page,
}) => {
  // A device store that never answers: the link's credential must be gone all the same.
  await page.addInitScript(() => {
    indexedDB.open = () => ({}) as IDBOpenDBRequest;
  });
  await page.goto("/retirar#AAAAAAAAAAAAAAAAAAAAAA.epoch.signature");
  await expect.poll(() => new URL(page.url()).hash).toBe("");
});

test("a withdrawal link this browser does not hold says the withdrawal could not finish, not the signature", async ({
  page,
}) => {
  await page.goto("/retirar#AAAAAAAAAAAAAAAAAAAAAA.epoch.signature");
  await expect(page.locator("#status")).toContainText("Não foi possível concluir a retirada");
});
