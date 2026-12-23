// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type Dialog, type Page } from "@playwright/test";
import {
  test,
  hook,
  publishSimplePetition,
  setLastIdentified,
  signByEmailFirstTime,
  copy,
  newPerson,
  type Person,
} from "./support.ts";

async function useRecoveryCode(page: Page, code: string) {
  await page.goto("/conta");
  await page.click("#recover-account summary");
  await page.fill("#recovery-input", code);
  await page.click("#recover");
}

test.describe.serial("administration in the browser", () => {
  let admin: Person;

  test.beforeAll(async ({ browser }) => {
    admin = await newPerson(browser);
    await admin.page.addInitScript(() => {
      document.addEventListener("admin:queue-ready", (event) => {
        const { section } = (event as CustomEvent<{ section(id: string, title: string): HTMLElement }>).detail;
        const panel = section("exemplo", "Exemplo");
        if (!panel.firstChild) panel.append("Trabalho do exemplo");
        document.dispatchEvent(new CustomEvent("admin:queue-count", { detail: { source: "exemplo", count: 2 } }));
      });
    });
  });

  test.afterAll(async () => {
    await admin?.context.close();
  });

  test("the printed code hands the account to one browser, which moderates, sets limits and degrades cleanly", async ({
    browser,
  }) => {
    const author = await newPerson(browser);
    await publishSimplePetition(author.page, "para-rever", "Petição para rever");
    await author.page.goto("/conta");
    await expect(author.page.locator("#petition-list")).toContainText("Petição para rever");
    await author.page.waitForLoadState("networkidle");
    const html = await author.page.content();
    expect(html.replace(/<script[^>]*application\/json[^]*?<\/script>/g, "")).not.toMatch(/administra/i);
    expect(html).not.toContain('"admin.');

    const { code } = (await hook(admin.page, "admin-code")) as { code: string };
    await useRecoveryCode(admin.page, code);
    await expect(admin.page.locator("#admin")).toContainText("Para concluir, confirme");
    admin.authenticator.resetPrompts();
    // Expired tab unlock says so instead of doing nothing.
    const unlock = await admin.page.evaluate(() => {
      const saved = JSON.stringify({ ...sessionStorage });
      sessionStorage.clear();
      return saved;
    });
    await admin.page.getByRole("button", { name: copy("admin.setup.button") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("account.locked"));
    await admin.page.evaluate((saved) => {
      for (const [key, value] of Object.entries(JSON.parse(saved) as Record<string, string>))
        sessionStorage.setItem(key, value);
    }, unlock);
    await admin.page.getByRole("button", { name: copy("admin.setup.button") }).click();
    await expect(admin.page.locator("#admin-recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
    expect(admin.authenticator.total()).toBe(1);

    // The printed code is dead.
    const other = await newPerson(browser);
    await useRecoveryCode(other.page, code);
    await expect(other.page.locator("#status")).toContainText("código");
    await expect(other.page.locator("#signed-in")).toBeHidden();
    await other.context.close();

    await admin.page.reload();
    await expect(admin.page.getByRole("heading", { name: copy("admin.title") })).toBeVisible();
    await expect(admin.page).toHaveURL(/#admin\/queue\/(petitions|reports)$/);
    const tabs = admin.page.getByRole("tablist", { name: copy("admin.title") });
    const sections = admin.page.getByRole("tablist", { name: copy("admin.tab.queue") });
    await expect(sections.getByRole("tab")).toHaveText([/^Petições/, /^Denúncias/, "Exemplo (2)"]);
    await sections.getByRole("tab", { name: "Exemplo (2)" }).click();
    await expect(admin.page).toHaveURL(/#admin\/queue\/exemplo$/);
    await admin.page.reload();
    const example = sections.getByRole("tab", { name: "Exemplo (2)" });
    await expect(example).toHaveAttribute("aria-selected", "true");
    await example.focus();
    await admin.page.keyboard.press("ArrowRight");
    await expect(sections.getByRole("tab", { name: /^Petições/ })).toBeFocused();
    await expect(admin.page).toHaveURL(/#admin\/queue\/petitions$/);

    await tabs.getByRole("tab", { name: copy("admin.petition") }).click();
    await admin.page.fill("#admin-petition", `/para-rever`);
    await admin.page.getByRole("button", { name: copy("admin.petition.search") }).click();
    await expect(admin.page.locator("#admin")).toContainText("Petição para rever");
    await admin.page.fill("#admin-note", "Vamos ver o texto com calma.");
    admin.page.once("dialog", (dialog) => void dialog.accept());
    admin.authenticator.resetPrompts();
    await admin.page.getByRole("button", { name: copy("admin.action.apply") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("admin.action.done"));
    expect(admin.authenticator.total()).toBe(1);

    const visitor = await browser.newPage();
    expect((await visitor.goto("/para-rever"))?.status()).toBe(404);
    await expect(visitor.locator("main")).toContainText(copy("moderation.hidden.title"));
    await visitor.close();

    // Public log shows the decision without contacting /api/author/; private note comes with "Sync now".
    await hook(author.page, "batch");
    await setLastIdentified(author.page, Date.now() - 7 * 3_600_000);
    const paths: string[] = [];
    author.page.on("request", (request) => paths.push(new URL(request.url()).pathname));
    await author.page.goto("/conta");
    const early = author.page.locator("#petition-list .notice");
    await expect(early).toContainText(copy("moderation.reason.under-review"));
    await expect(early).toContainText(copy("account.moderation.detailsPending"));
    expect(paths.filter((path) => path.startsWith("/api/author/"))).toEqual([]);
    await author.page.locator('.account-menu a[href="#security"]').click();
    await author.page.click("#backup-now");
    await expect(author.page.locator("#status")).toContainText(copy("account.backup.done"));
    await author.page.locator('.account-menu a[href="#activity"]').click();
    const notice = author.page.locator("#petition-list .notice");
    await expect(notice).toContainText("Vamos ver o texto com calma.");
    await notice.locator("textarea").fill("O texto cumpre os termos.");
    await notice.getByRole("button", { name: copy("account.moderation.request") }).click();
    await expect(author.page.locator("#petition-list .notice")).toContainText("Pedido de revisão enviado");

    await admin.page.reload();
    await expect(admin.page.locator("#admin")).toContainText(copy("admin.reports.fromAuthor"));
    await expect(admin.page.locator("#admin")).toContainText("O texto cumpre os termos.");

    // Limits: one passkey prompt sets and clears a daily cap; invalid domain is refused by rule.
    await admin.page.getByRole("tab", { name: copy("admin.tab.settings") }).click();
    const accept = (dialog: Dialog) => void dialog.accept();
    admin.page.on("dialog", accept);
    const prompts = admin.authenticator.total();
    await expect(admin.page.getByLabel(copy("admin.limits.timeZone"))).toHaveValue("Europe/Lisbon");
    const publications = admin.page.getByLabel(copy("admin.limits.publications"), { exact: true });
    await publications.fill("40");
    await admin.page.getByRole("button", { name: copy("admin.limits.save") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("admin.limits.saved"));
    expect(admin.authenticator.total()).toBe(prompts + 1);
    await publications.fill("");
    await admin.page.getByRole("button", { name: copy("admin.limits.save") }).click();
    await expect(admin.page.locator("#admin")).toContainText("petições por dia sem limite");
    await admin.page.fill("#admin-limit-exempt", "açores.pt");
    await admin.page.getByRole("button", { name: copy("admin.limits.save") }).click();
    await expect(admin.page.locator("#admin-status")).toHaveText(copy("admin.limits.domain", { domain: "açores.pt" }));
    admin.page.off("dialog", accept);
    await hook(admin.page, "batch");
    const log = (await (await admin.page.request.get("/api/transparency?page=0")).json()) as {
      entries: { kind: string }[];
    };
    expect(log.entries.filter((entry) => entry.kind === "limits")).toHaveLength(2);
    await author.context.close();
  });

  test("reports open inline in the queue and stale report-state responses never overwrite the active filter", async ({
    browser,
  }) => {
    const author = await newPerson(browser);
    await publishSimplePetition(author.page, "a-rever-aqui", "Petição a rever aqui");
    const reporter = await newPerson(browser);
    await signByEmailFirstTime(reporter.page, "a-rever-aqui", "Rita Denunciante", "rita-revisao@example.org");
    await hook(reporter.page, "batch");
    await reporter.page.goto("/denunciar?p=a-rever-aqui");
    await reporter.page.check('input[name="reason"][value="spam"]');
    await reporter.page.fill("#details", "Parece publicidade.");
    await reporter.page.click("#report-send");
    await expect(reporter.page.locator("#status")).toContainText(copy("report.later"));
    await setLastIdentified(reporter.page, 0);
    await reporter.page.click("#report-send");
    // The message is on the page from the start, hidden: it shows once the report is in.
    await expect(reporter.page.locator("#report-done")).toBeVisible({ timeout: 120_000 });

    // The report came hours after the administrator's sign-in: a change to the queue needs a fresh one.
    await admin.page.goto("/conta");
    await Promise.all([admin.page.waitForEvent("load"), admin.page.click("#sign-out")]);
    await admin.page.click("#sign-in");
    await admin.page
      .getByRole("tablist", { name: copy("admin.tab.queue") })
      .getByRole("tab", { name: /Denúncias/ })
      .click();
    const item = admin.page.locator(".review-item", { hasText: "Parece publicidade." }).first();
    await expect(item).toBeVisible();
    await item.getByRole("button", { name: copy("admin.reports.reviewHere") }).click();
    const inline = item.locator(".review-inline");
    await expect(inline).toContainText("Petição a rever aqui");
    await item.getByRole("button", { name: copy("admin.reports.hideReview") }).click();
    await expect(inline).toBeHidden();

    // Refresh failure reports an error; out-of-order state loads and in-flight actions keep the chosen filter.
    await admin.page.getByText(copy("admin.reports.all")).click();
    const history = admin.page.locator("details .review-item", { hasText: "Parece publicidade." });
    await expect(history).toBeVisible();
    await admin.page.route("**/api/account/admin/reports?estado=*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
    );
    await history.getByRole("button", { name: copy("admin.reports.close"), exact: true }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("error.generic"));
    await admin.page.unroute("**/api/account/admin/reports?estado=*");

    const state = admin.page.locator("#admin-report-state");
    await state.selectOption("review");
    let releaseOpen = () => {};
    const openHeld = new Promise<void>((resolve) => (releaseOpen = resolve));
    await admin.page.route("**/api/account/admin/reports?estado=open", async (route) => {
      await openHeld;
      await route.continue();
    });
    const openAnswer = admin.page.waitForResponse((response) => response.url().includes("estado=open"));
    await state.selectOption("open");
    await state.selectOption("closed");
    await expect(history).toBeVisible();
    releaseOpen();
    await openAnswer;
    await expect(history).toBeVisible();
    await admin.page.unroute("**/api/account/admin/reports?estado=open");

    let releaseAction = () => {};
    const actionHeld = new Promise<void>((resolve) => (releaseAction = resolve));
    await admin.page.route(/\/api\/account\/admin\/reports\/[^/?]+$/, async (route) => {
      await actionHeld;
      await route.continue();
    });
    await history.getByRole("button", { name: copy("admin.reports.reopen"), exact: true }).click();
    await state.selectOption("open");
    await expect(history).toBeHidden();
    releaseAction();
    await expect(history).toBeVisible();
    await admin.page.unroute(/\/api\/account\/admin\/reports\/[^/?]+$/);
    for (const actor of [author, reporter]) await actor.context.close();
  });

  test("an automated hide is upheld in place and module lists support bulk retry, dismiss and removal", async ({
    browser,
  }) => {
    const author = await newPerson(browser);
    await publishSimplePetition(author.page, "verificada", "Petição verificada automaticamente");
    expect(await hook(author.page, "automated-hide?slug=verificada")).toMatchObject({ ok: true });
    for (const [slug, title] of [
      ["lote-um", "Primeira petição do lote"],
      ["lote-dois", "Segunda petição do lote"],
      ["lote-tres", "Terceira petição do lote"],
    ] as const) {
      const other = await newPerson(browser);
      await publishSimplePetition(other.page, slug, title);
      expect(await hook(other.page, `mark?slug=${slug}`)).toMatchObject({ ok: true });
      await other.context.close();
    }

    await admin.page.goto("/conta");
    const panel = admin.page.locator("#admin-panel-queue");
    await expect(panel.getByRole("row").filter({ hasText: "Petição verificada automaticamente" })).toContainText(
      /spam/i,
    );
    await panel.getByRole("button", { name: "Petição verificada automaticamente" }).click();
    const entry = panel.locator('td[colspan="3"]');
    await expect(panel).toContainText("Looks like advertising.");
    await entry.getByLabel(copy("admin.action.category")).selectOption("spam");
    admin.page.once("dialog", (dialog) => void dialog.accept());
    admin.authenticator.resetPrompts();
    await entry.getByRole("button", { name: copy("admin.action.apply") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("admin.action.done"));
    expect(admin.authenticator.total()).toBe(1);

    // Bulk action retries a lost answer without re-prompting, then offers an unrecorded item separately.
    const list = panel.locator("section.card", { hasText: "Lista de teste" });
    await list.getByLabel("Primeira petição do lote").check();
    await list.getByLabel("Segunda petição do lote").check();
    await list.getByLabel(copy("admin.bulk.action")).selectOption("block");
    await list.getByLabel(copy("admin.action.category")).selectOption("spam");
    let posts = 0;
    await admin.page.route("**/api/account/admin/moderation/batch", async (route) => {
      posts++;
      const response = await route.fetch();
      if (posts === 1) return route.abort();
      if (posts > 2) return route.fulfill({ response });
      const body = (await response.json()) as { results: { petitionId: string; ok: boolean }[] };
      body.results[1] = { petitionId: body.results[1]!.petitionId, ok: false, error: "not-recorded" } as never;
      return route.fulfill({ response, json: body });
    });
    const dialogs: string[] = [];
    const accept = (dialog: Dialog) => {
      dialogs.push(dialog.message());
      void dialog.accept();
    };
    admin.page.on("dialog", accept);
    admin.authenticator.resetPrompts();
    await list.getByRole("button", { name: copy("admin.bulk.apply") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText("Feito em 1 petições; 1 não puderam ser alteradas");
    expect(dialogs.at(-1)).toContain("1 petição não tem registo da alteração");
    expect(posts).toBe(3);
    expect(admin.authenticator.total()).toBe(2);
    admin.page.off("dialog", accept);
    await admin.page.unroute("**/api/account/admin/moderation/batch");

    // Dismiss needs no passkey; bulk removal erases text and reveals under "show removed".
    admin.authenticator.resetPrompts();
    await list.getByLabel("Terceira petição do lote").check();
    await list.getByRole("button", { name: copy("admin.bulk.dismiss") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("admin.bulk.dismissed.one"));
    expect(admin.authenticator.total()).toBe(0);

    await admin.page
      .getByRole("tablist", { name: copy("admin.title") })
      .getByRole("tab", { name: copy("admin.petition") })
      .click();
    const recent = admin.page
      .locator("#admin-panel-petitions section", { hasText: "Lista de teste" })
      .or(admin.page.locator("#admin-panel-petitions section").last());
    await recent.getByLabel("Terceira petição do lote").check();
    await recent.getByLabel(copy("admin.bulk.action")).selectOption("remove");
    // A removal asks twice.
    admin.page.on("dialog", accept);
    await recent.getByRole("button", { name: copy("admin.bulk.apply") }).click();
    await expect(admin.page.locator("#admin-status")).toContainText(copy("admin.bulk.done.one"));
    admin.page.off("dialog", accept);
    const title = recent.getByRole("button", { name: "/lote-tres" });
    await expect(title).toBeHidden();
    await recent.getByLabel(/Mostrar petições retiradas \(1\)/).check();
    await expect(title).toBeVisible();

    // The author is told, once published. After the queue's work: the slot that closes here ends the fresh session.
    await hook(author.page, "batch");
    await author.page.goto("/conta");
    const notice = author.page.locator("#petition-list .notice").first();
    await expect(notice).toContainText(copy("history.moderation.unpublishAutomated"));
    await expect(notice).toContainText(copy("account.moderation.byPeopleOthers"));

    // If the admin bundle fails to load, the ordinary account tasks still render cleanly.
    await admin.page.route("**/static/build/admin-*.js*", (route) => route.abort());
    const failed = admin.page.waitForEvent("requestfailed", (req) => req.url().includes("/static/build/admin-"));
    await admin.page.goto("/conta");
    await failed;
    await expect(admin.page.locator("#activity")).toBeVisible();
    await expect(admin.page.locator("#admin")).toBeHidden();
    await author.context.close();
  });
});
