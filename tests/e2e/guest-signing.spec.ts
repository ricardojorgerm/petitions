// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  test,
  hook,
  OTHER_CC,
  publishSimplePetition,
  receivedCount,
  type Authenticator,
  copy,
  expectSigningDone,
  newPerson,
} from "./support.ts";

/**
 * Signing without an account: the email is the second step, the link confirms it, and withdrawal goes by an
 * emailed link (or a withdrawal code from another device). No passkey prompt anywhere for the guest.
 */

interface Actor {
  context: BrowserContext;
  page: Page;
  authenticator: Authenticator;
  /** Every /api/ request this browser sent with a cookie. */
  cookied: string[];
  /** Every /api/ request path this browser sent. */
  requests: string[];
}

async function actor(browser: Browser): Promise<Actor> {
  const person = await newPerson(browser);
  const { page } = person;
  const cookied: string[] = [];
  const requests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return;
    // A request that carries its proof of work is the one the site acts on; the try before it is only asked for one.
    requests.push(`${request.method()} ${path}${request.headers()["x-work"] ? " with its proof of work" : ""}`);
    if (request.headers()["cookie"]) cookied.push(path);
  });
  return { ...person, cookied, requests };
}

/** The latest email to `email`, delivered at the next sending time, and its link. */
async function emailTo(page: Page, email: string): Promise<{ text: string; link: string }> {
  await hook(page, "advance?minutes=20");
  await hook(page, "tick");
  const emails = (await hook(page, "emails", "GET")) as { to: string; text: string }[];
  const text = emails.filter((candidate) => candidate.to === email).at(-1)!.text;
  return { text, link: /https?:\/\/[^/\s]+\/(confirmar|retirar)#\S+/.exec(text)![0] };
}

async function signAsGuest(page: Page, slug: string, name: string, email: string): Promise<void> {
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", name);
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", OTHER_CC);
  await page.check("#consent");
  await page.click("#continue");
  // No account step: the email comes second, with signing in one button away.
  await expect(page.locator("#step-3")).toBeVisible();
  await expect(page.locator("#guest-sign-in")).toBeVisible();
  await page.fill("#email", email);
  await page.click("#submit");
  await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
}

async function confirm(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await expectSigningDone(page);
}

test.describe.serial("signing without an account", () => {
  let author: Actor;
  let laptop: Actor;
  let phone: Actor;
  const slug = "sem-conta";
  const title = "Mais bancos no jardim";
  let code = "";

  test.beforeAll(async ({ browser }) => {
    author = await actor(browser);
    laptop = await actor(browser);
    phone = await actor(browser);
    await publishSimplePetition(author.page, slug, title, { guests: true });
    await hook(author.page, "tick");
  });

  test("laptop, phone, laptop: the link sends nothing elsewhere and finishes in the browser that signed", async () => {
    await signAsGuest(laptop.page, slug, "Rita Convidada", "rita@example.test");
    const { text, link } = await emailTo(laptop.page, "rita@example.test");
    expect(text).not.toContain(slug);
    expect(text).not.toContain(title);

    await phone.page.goto(link);
    await expect(phone.page.locator("#status strong")).toHaveText("Sem efeito.");
    await expect(phone.page.locator("#status")).toContainText(
      "abra esta mesma ligação no navegador onde preencheu o formulário",
    );
    expect(phone.requests.some((request) => request.includes("/api/submissions"))).toBe(false);

    await confirm(laptop.page, link);
    await expect(laptop.page.locator("#guest-code")).toBeVisible();
    code = (await laptop.page.textContent("#guest-code-value")) ?? "";
    expect(code).toMatch(/^[A-Z2-7]{4}-/);

    expect(laptop.authenticator.total()).toBe(0);
    expect(laptop.cookied).toEqual([]);
    // A guest proves alone in a throwaway group: no member list is fetched.
    expect(laptop.requests.some((request) => request.includes("/api/groups/"))).toBe(false);

    await hook(laptop.page, "batch");
    await laptop.page.goto(`/${slug}`);
    await expect.poll(() => receivedCount(laptop.page)).toBe(2);
  });

  test("the same mailbox again on this browser sends nothing; another mailbox signs", async () => {
    await signAsGuest(laptop.page, slug, "Rita Convidada", "rita@example.test");
    const again = await emailTo(laptop.page, "rita@example.test");
    await laptop.page.goto(again.link);
    await expect(laptop.page.locator("#status")).toContainText(
      "Neste navegador há um registo de assinatura desta petição com esse email",
    );

    await signAsGuest(laptop.page, slug, "Sofia Vizinha", "sofia@example.test");
    await confirm(laptop.page, (await emailTo(laptop.page, "sofia@example.test")).link);
    await hook(laptop.page, "batch");
    await laptop.page.goto(`/${slug}`);
    await expect.poll(() => receivedCount(laptop.page)).toBe(3);
  });

  test("withdraws by link on this browser, only for that mailbox, and by code from another device", async () => {
    await laptop.page.goto(`/${slug}/retirar`);
    await laptop.page.fill("#guest-email", "sofia@example.test");
    await laptop.page.click("#guest-withdraw-send");
    await expect(laptop.page.locator("#wait-address")).toHaveText("sofia@example.test");
    await expect(laptop.page.locator("#waiting")).toContainText("neste mesmo navegador e dispositivo");
    await laptop.page.goto((await emailTo(laptop.page, "sofia@example.test")).link);
    await expect(laptop.page.locator("#done-message")).toContainText(copy("withdraw.received"));

    // No receipt on the phone: the code is asked for before any email.
    await phone.page.goto(`/${slug}/retirar`);
    await expect(phone.page.locator("#guest-code")).toBeVisible();
    await phone.page.fill("#guest-email", "rita@example.test");
    await phone.page.click("#guest-withdraw-send");
    await expect(phone.page.locator("#status")).toContainText("Este navegador não tem registo da sua assinatura");
    await expect(phone.page.locator("#guest-code")).toBeFocused();
    expect(phone.requests.some((request) => request.includes("/api/withdrawals/"))).toBe(false);

    // With only someone else's receipt, the phone can tell only after the link.
    await signAsGuest(phone.page, slug, "Tomás Vizinho", "tomas@example.test");
    await confirm(phone.page, (await emailTo(phone.page, "tomas@example.test")).link);
    await phone.page.goto(`/${slug}/retirar`);
    await expect(phone.page.locator("#guest-code")).toBeHidden();
    await phone.page.fill("#guest-email", "rita@example.test");
    await phone.page.click("#guest-withdraw-send");
    await expect(phone.page.locator("#wait-address")).toHaveText("rita@example.test");
    await phone.page.goto((await emailTo(phone.page, "rita@example.test")).link);
    await expect(phone.page.locator("#status strong")).toHaveText("É preciso o código.");
    await expect(phone.page.locator("#status")).toContainText("Se guardou o código de retirada");
    // Another tab clears the browser's shared pointer to its own withdrawal: this page's code still goes
    // with the withdrawal it asked the code for.
    await phone.page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("petitions", 1);
          open.onsuccess = () => {
            const transaction = open.result.transaction("device", "readwrite");
            transaction.objectStore("device").delete("withdraw-active");
            transaction.oncomplete = () => {
              open.result.close();
              resolve();
            };
            transaction.onerror = () => reject(transaction.error);
          };
        }),
    );
    await phone.page.fill("#guest-code", code);
    // A double submit sends one notice.
    await phone.page.locator("#guest-code-form").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(phone.page.locator("#done-message")).toContainText(copy("withdraw.received"));
    expect(
      phone.requests.filter((request) => request === "POST /api/withdrawals/guest with its proof of work"),
    ).toHaveLength(1);
    // The code went with the notice: it is no longer in the page.
    await expect(phone.page.locator("#guest-code")).toHaveValue("");

    expect(laptop.authenticator.total() + phone.authenticator.total()).toBe(0);
    await hook(laptop.page, "batch");
    // The test server is shared by every spec: only this petition's notices count here.
    const dump = (await hook(laptop.page, "dump", "GET")) as {
      petitions: { id: string; slug: string }[];
      withdrawal_notices: { petitionId: string }[];
    };
    const petitionId = dump.petitions.find((petition) => petition.slug === slug)!.id;
    expect(dump.withdrawal_notices.filter((notice) => notice.petitionId === petitionId)).toHaveLength(2);
  });

  test("keeps no secret, mailbox key or address on the server", async () => {
    const dump = JSON.stringify(await hook(laptop.page, "dump", "GET"));
    expect(dump).not.toContain("rita@example.test");
    expect(dump).not.toContain("sofia@example.test");
    expect(dump).not.toContain(code.replaceAll("-", ""));
  });

  test("an account made after a guest signature joins without a second email, and withdraws that signature", async ({
    browser,
  }) => {
    const newcomer = await actor(browser);
    await signAsGuest(newcomer.page, slug, "Tiago Novo", "tiago@example.test");
    await confirm(newcomer.page, (await emailTo(newcomer.page, "tiago@example.test")).link);
    const emailsBefore = ((await hook(newcomer.page, "emails", "GET")) as unknown[]).length;
    await expect(newcomer.page.locator("#guest-account")).toBeVisible();
    await newcomer.page.click("#guest-adopt");
    await expect(newcomer.page.locator("#status")).toContainText(copy("confirm.guest.account.joined"), {
      timeout: 60_000,
    });
    await expect(newcomer.page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
    await expect(newcomer.page.locator("#guest-code")).toBeHidden();
    expect(newcomer.authenticator.prompts.creates).toBe(1);
    await hook(newcomer.page, "advance?minutes=20");
    await hook(newcomer.page, "tick");
    expect(((await hook(newcomer.page, "emails", "GET")) as unknown[]).length).toBe(emailsBefore);

    // The account's own proof would not match a guest's signature: its code goes by email instead.
    await newcomer.page.goto(`/${slug}/retirar`);
    await newcomer.page.click("#withdraw");
    await expect(newcomer.page.locator("#status")).toContainText(copy("withdraw.guest.inAccount"));
    await newcomer.page.fill("#email", "outro@example.test");
    await newcomer.page.click("#withdraw-email-send");
    await expect(newcomer.page.locator("#wait-address")).toHaveText("outro@example.test");
    await newcomer.page.goto((await emailTo(newcomer.page, "outro@example.test")).link);
    await expect(newcomer.page.locator("#done-message")).toContainText(copy("withdraw.received"));
  });

  test("a guest signature goes to an account the signer already has", async ({ browser }) => {
    const { page } = await actor(browser);
    await signAsGuest(page, slug, "Vera Regressada", "vera@example.test");
    const { link } = await emailTo(page, "vera@example.test");
    await page.goto("/criar");
    await page.click("#create-account");
    await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
    await confirm(page, link);
    await page.click("#guest-adopt-existing");
    await expect(page.locator("#status")).toContainText(copy("confirm.guest.account.saved"));
    await page.goto("/conta#signatures");
    await page.click("#signatures-actions button");
    await expect(page.locator("#receipt-list")).toContainText(title);
  });

  test("a members-only petition keeps today's page", async ({ browser }) => {
    const other = await actor(browser);
    await publishSimplePetition(other.page, "so-com-conta", "Só com conta");
    await other.page.goto("/so-com-conta/assinar");
    await expect(other.page.locator("#create-account")).toHaveCount(1);
    await expect(other.page.locator("#guest-email")).toHaveCount(0);
  });

  test("a member's signature beside the guests' is delivered: none is set aside", async ({ browser }) => {
    const member = await actor(browser);
    await publishSimplePetition(member.page, "de-um-membro", "De um membro");
    await member.page.goto(`/${slug}/assinar`);
    await member.page.fill("#f-fullName", "Marta Membro");
    await member.page.selectOption("#f-identityDocument-type", "cc");
    await member.page.fill("#f-identityDocument", OTHER_CC);
    await member.page.check("#consent");
    await member.page.click("#continue");
    // This browser holds an account, so it leads; one just made was identified too recently for the allowance.
    await member.page.click("#sign-in");
    await member.page.fill("#email", "marta@example.test");
    await member.page.click("#submit");
    await expect(member.page.locator("#done-message")).toContainText(copy("share.wait"));
    await hook(member.page, "advance?minutes=235");
    await confirm(member.page, (await emailTo(member.page, "marta@example.test")).link);
    await hook(member.page, "batch");

    const { petitionId } = JSON.parse(
      (await (await author.page.request.get(`/${slug}/documento.json`)).json()).document,
    ) as { petitionId: string };
    await author.page.goto(`/autor/${petitionId}/lista`);
    await author.page.click("#extract");
    await expect(author.page.locator("#pages img").first()).toBeVisible();
    // The guests' three withdrawals, one through an account, and nothing set aside.
    await expect(author.page.locator("#opened-summary")).toHaveText(copy("delivery.review.withdrawn", { count: 3 }));
  });
});
