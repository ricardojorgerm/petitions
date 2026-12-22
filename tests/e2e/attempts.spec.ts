// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type Browser, type Page } from "@playwright/test";
import {
  test,
  reviewForPublish,
  addAuthenticator,
  hook,
  publishSimplePetition,
  serverNow,
  setLastIdentified,
  signByEmailFirstTime,
  VALID_CC,
  OTHER_CC,
  receivedCount,
  copy,
  expectSigningDone,
} from "./support.ts";

/** A signing attempt survives a lost answer and is settled by resending the same body. */

async function browserOnly(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await addAuthenticator(context, page);
  return page;
}

async function person(browser: Browser): Promise<Page> {
  const page = await browserOnly(browser);
  // Accounts are made where they are needed: here, the editor's first step.
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  return page;
}

async function fillForm(page: Page, slug: string, name: string, document: string): Promise<void> {
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", name);
  await page.fill("#f-identityDocument", document);
  await page.check("#consent");
  await page.click("#continue");
  await expect(page.locator("#step-2")).toBeVisible();
}

async function count(page: Page, slug: string): Promise<string> {
  await page.goto(`/${slug}`);
  return String(await receivedCount(page));
}

test.describe.serial("signing attempts: three outcomes, exact retries", () => {
  const slug = "bancos-jardim";
  const second = "bancos-praia";

  test.beforeAll(async ({ browser }) => {
    const author = await person(browser);
    await author.goto("/criar");
    await expect(author.locator("#editor")).toBeVisible();
    await author.fill("#title", "Mais bancos no jardim");
    await author.fill("#summary", "Pedimos à junta mais bancos no jardim.");
    await author.locator(".section-title").first().fill("O pedido");
    await author.locator(".section-body").first().fill("Pôr bancos.");
    await author.fill("#recipient", "Junta de Freguesia");
    await reviewForPublish(author, slug);
    await author.fill("#author-fullName", "Teresa Autora");
    await author.fill("#author-identityDocument", VALID_CC);
    await author.check("#undertaking");
    await author.click("#publish");
    await author.waitForURL(`**/${slug}`);
    await publishSimplePetition(await browserOnly(browser), second, "Mais bancos na praia");
  });

  for (const [index, fault] of [
    "the answer is lost after the site saved it",
    "the request never reaches the site",
  ].entries()) {
    test(`immediate route: ${fault} → unknown → "try again" re-sends the same body → one signature`, async ({
      browser,
    }) => {
      const page = await browserOnly(browser);
      await hook(page, "batch");
      await signByEmailFirstTime(page, slug, ["Rui Lopes", "Rita Lopes"][index]!, `rui${index}@example.org`);
      await hook(page, "batch");
      const before = Number(await count(page, second));
      await setLastIdentified(page, Date.now() - 7 * 3_600_000);
      await fillForm(page, second, ["Rui Lopes", "Rita Lopes"][index]!, OTHER_CC);
      await page.route("**/api/submissions", async (route) => {
        if (fault.startsWith("the answer")) await route.fetch(); // the site processes it; the reply is lost
        await route.abort();
      });
      await page.click("#sign-in");
      await expect(page.locator("#done-message")).toContainText("não sabemos se a assinatura foi recebida", {
        timeout: 300_000,
      });
      await expect(page.locator("#done-message .completion-check")).toHaveCount(0);
      await expect(page.locator("#completion-share")).toBeHidden();
      await page.unroute("**/api/submissions");
      await page.click("#done-next button");
      await expect(page.locator("#done-message")).toHaveText(copy("confirm.done"));
      await hook(page, "batch");
      expect(Number(await count(page, second))).toBe(before + 1);
      await page.context().close();
    });
  }

  test("a shard whose node stops answering returns busy and the browser automatically retries the acknowledged request", async ({
    browser,
  }, testInfo) => {
    const page = await browserOnly(browser);
    try {
      await hook(page, "batch");
      await signByEmailFirstTime(page, slug, "Sara Lopes", "scratch-cutover@example.org");
      await hook(page, "batch");
      const before = Number(await count(page, second));
      await setLastIdentified(page, Date.now() - 7 * 3_600_000);
      await fillForm(page, second, "Sara Lopes", OTHER_CC);

      const requests: (string | null)[] = [];
      const statuses: number[] = [];
      let busyDeliveredAt = 0;
      let retryBackoffMs = 0;
      let retryResponseMs = 0;
      await page.route("**/api/submissions", async (route) => {
        const request = route.request();
        // A request that carries its proof of work is the one the site acts on; the try before it is only asked for one.
        if (!request.headers()["x-work"]) return route.continue();
        requests.push(request.postData());
        if (requests.length === 1) {
          const { epochId, salt } = (request.postDataJSON() as { ticket: { epochId: string; salt: string } }).ticket;
          const placement = await page.request.post("/__test/scratch-place-ticket", { data: { epochId, salt } });
          expect(await placement.json()).toEqual({ ready: true });
          expect((await route.fetch()).ok()).toBe(true);
          expect(await hook(page, "scratch-owner-away")).toEqual({ away: true });
          // The client missed the acknowledgement. Its request, sent again with a new proof of work, now finds
          // that the node owning its ticket's shard does not answer.
          const { "x-work": _, ...headers } = request.headers();
          const { challenge } = (await (await route.fetch({ headers })).json()) as { challenge: string };
          const counter = await page.evaluate(
            (asked) =>
              (window as unknown as { petitionsSolver: (c: string) => Promise<number> }).petitionsSolver(asked),
            challenge,
          );
          const busy = await route.fetch({ headers: { ...headers, "x-work": `${challenge}.${counter}` } });
          expect(await busy.json()).toMatchObject({ error: "busy" });
          statuses.push(busy.status());
          // The node answers again; a retry that still finds it paused is told busy once more.
          expect(await hook(page, "scratch-owner-back")).toEqual({ back: true });
          busyDeliveredAt = performance.now();
          await route.fulfill({ response: busy });
          return;
        }
        const retryStartedAt = performance.now();
        retryBackoffMs ||= retryStartedAt - busyDeliveredAt;
        const retry = await route.fetch();
        retryResponseMs = performance.now() - retryStartedAt;
        statuses.push(retry.status());
        await route.fulfill({ response: retry });
      });

      await page.click("#sign-in");
      await expectSigningDone(page);
      // Every attempt is the same request; any that arrive before the node is reached again are told busy again.
      expect(requests[0]).toBeTruthy();
      for (const sent of requests) expect(sent).toBe(requests[0]);
      expect(statuses).toHaveLength(requests.length);
      expect(statuses[0]).toBe(503);
      expect(statuses.at(-1)).toBe(200);
      expect(statuses.slice(1, -1).every((code) => code === 503)).toBe(true);
      await testInfo.attach("scratch-busy-retry-latency", {
        body: JSON.stringify({ retryBackoffMs, retryResponseMs }),
        contentType: "application/json",
      });
      await hook(page, "batch");
      expect(Number(await count(page, second))).toBe(before + 1);
    } finally {
      await page.context().close();
    }
  });

  test("email route: a definite refusal leaves no block; an unconfirmed attempt expires after 72 hours", async ({
    browser,
  }) => {
    const page = await person(browser);
    await hook(page, "batch");
    await fillForm(page, slug, "Inês Rocha", OTHER_CC);
    // A new account here: its creation was an identified moment, so this signature confirms by email.
    await page.click("#sign-in");
    await page.fill("#email", "ines@example.org");
    await page.route("**/api/tickets/email", (route) =>
      route.fulfill({ status: 429, contentType: "application/json", body: '{"error":"rate-limited"}' }),
    );
    await page.click("#submit");
    await expect(page.locator("#status")).toContainText(copy("error.rate-limited"));
    await page.unroute("**/api/tickets/email");

    // Refused, so nothing blocks the next try. This time the answer is lost after the email was queued.
    await page.route("**/api/tickets/email", async (route) => {
      await route.fetch();
      await route.abort();
    });
    await page.click("#submit");
    await expect(page.locator("#done-message")).toContainText("O email pode chegar na mesma");
    await page.unroute("**/api/tickets/email");

    // After the 72-hour device lifetime, the unconfirmed email attempt no longer persists a marker.
    await page.clock.setFixedTime((await serverNow(page)) + 4 * 86_400_000);
    await fillForm(page, slug, "Inês Rocha", OTHER_CC);
    await page.click("#sign-in");
    await expect(page.locator("#email")).toBeVisible();
    await expect(page.locator("#done")).toBeHidden();
    await page.clock.setFixedTime(await serverNow(page));
    await page.fill("#email", "ines@example.org");
    await page.click("#submit");
    await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
    await page.goto("/conta#signatures");
    await page.click("#signatures-actions button");
    await expect(page.locator("#receipt-list")).toContainText("A aguardar confirmação por email");
    await expect(page.locator("#receipt-list")).not.toContainText("assinada em");
    await expect(page.locator("#receipt-list a[href$='/assinar']")).toBeVisible();
    await expect(page.locator("#receipt-list a[href$='/retirar']")).toHaveCount(0);
    await page.context().close();
  });
});
