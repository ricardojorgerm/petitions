// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * E2E helpers: a CDP virtual authenticator per browser context (PRF on or
 * off), a prompt counter (one OS passkey dialog = one create() or get()),
 * the test server's hooks and the first-signature flow.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { expect, test as base, type Browser, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { createTranslator } from "@petitions/core/i18n";

/** The site's pt-PT messages, as the app ships them. */
export const messages = JSON.parse(
  readFileSync(new URL("../../locales/pt-PT.json", import.meta.url), "utf8"),
) as Record<string, string>;
const translator = createTranslator("pt-PT", messages);

/**
 * The site's pt-PT copy for `key`, interpolated as the app does it, so a test names what the page says rather than
 * its wording. Throws for a key that does not exist.
 */
export function copy(key: string, params?: Record<string, string | number>): string {
  if (!Object.hasOwn(messages, key)) throw new Error(`no message ${key}`);
  return translator.t(key, params);
}

/** The uncaught errors the pages of the running test threw (the worker runs one test at a time). */
const pageErrors: string[] = [];
const failOnPageError = (page: Page): void => {
  page.on("pageerror", (error) => pageErrors.push(error.message));
};

/**
 * Playwright's `test`, failing any test whose pages threw an uncaught error: every page of every context made
 * from the `browser` is watched, whichever way the spec makes it.
 */
export const test = base.extend<{ noPageErrors: undefined }, { browser: Browser; tourSeen: boolean }>({
  // The welcome tour opens by itself on a browser's first visit to the home page: browsers here have seen it, unless
  // a spec says otherwise (`test.use({ tourSeen: false })`).
  tourSeen: [true, { option: true, scope: "worker" }],
  browser: [
    async ({ browser, tourSeen }, use) => {
      const seen = (target: BrowserContext | Page) =>
        tourSeen
          ? target.addInitScript(() => {
              try {
                localStorage.setItem("petitions-tour", "seen");
              } catch {
                // A page with no storage (about:blank) has no tour either.
              }
            })
          : undefined;
      const watched = new Proxy(browser, {
        get(target, name) {
          const member = Reflect.get(target, name, target);
          if (name === "newContext")
            return async (...args: Parameters<Browser["newContext"]>) => {
              const context = await target.newContext(...args);
              context.on("page", failOnPageError);
              await seen(context);
              return context;
            };
          if (name === "newPage")
            return async (...args: Parameters<Browser["newPage"]>) => {
              const page = await target.newPage(...args);
              failOnPageError(page);
              await seen(page);
              return page;
            };
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      await use(watched);
    },
    { scope: "worker" },
  ],
  noPageErrors: [
    async ({ browser: _browser }, use) => {
      await use(undefined);
      expect(pageErrors.splice(0), "uncaught page errors").toEqual([]);
    },
    { auto: true },
  ],
});

export interface Authenticator {
  cdp: CDPSession;
  authenticatorId: string;
  prompts: { creates: number; gets: number };
  resetPrompts(): void;
  total(): number;
}

export async function addAuthenticator(
  context: BrowserContext,
  page: Page,
  options: { prf?: boolean } = {},
): Promise<Authenticator> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: options.prf ?? true,
    },
  });
  const prompts = { creates: 0, gets: 0 };
  cdp.on("WebAuthn.credentialAdded", () => prompts.creates++);
  cdp.on("WebAuthn.credentialAsserted", () => prompts.gets++);
  return {
    cdp,
    authenticatorId,
    prompts,
    resetPrompts() {
      prompts.creates = 0;
      prompts.gets = 0;
    },
    total: () => prompts.creates + prompts.gets,
  };
}

export interface Person {
  context: BrowserContext;
  page: Page;
  authenticator: Authenticator;
}

/** A person: a browser context of their own, with a virtual authenticator, as every flow starts. */
export async function newPerson(browser: Browser, options: { prf?: boolean; baseURL?: string } = {}): Promise<Person> {
  const context = await browser.newContext(options.baseURL ? { baseURL: options.baseURL } : {});
  const page = await context.newPage();
  return { context, page, authenticator: await addAuthenticator(context, page, { prf: options.prf ?? true }) };
}

/** The test server's clock (hooks can move it ahead of the browser's). */
export async function serverNow(page: Page): Promise<number> {
  const { now } = (await hook(page, "advance?minutes=0")) as { now: string };
  return Date.parse(now);
}

export async function hook(page: Page, path: string, method: "GET" | "POST" = "POST"): Promise<unknown> {
  const response = await page.request.fetch(`/__test/${path}`, { method });
  if (!response.ok()) throw new Error(`/__test/${path} failed (${response.status()})`);
  return response.json();
}

/** Whether the device IndexedDB store holds a value under `key`. */
export async function hasDeviceValue(page: Page, key: string): Promise<boolean> {
  return page.evaluate(
    (name) =>
      new Promise<boolean>((resolve, reject) => {
        const open = indexedDB.open("petitions", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("device");
        open.onsuccess = () => {
          const request = open.result.transaction("device").objectStore("device").getKey(name);
          request.onsuccess = () => {
            open.result.close();
            resolve(request.result !== undefined);
          };
          request.onerror = () => reject(request.error);
        };
      }),
    key,
  );
}

/** An email the test server's mailer kept. */
export interface SentEmail {
  to: string;
  subject: string;
  text: string;
}

/** The confirmation links in the emails sent to `to`, oldest first, whatever host the instance runs on. */
export function confirmLinksFrom(emails: readonly SentEmail[], to: string): string[] {
  return emails
    .filter((email) => email.to === to)
    .map((email) => /https?:\/\/[^/\s]+\/confirmar#\S+/.exec(email.text)?.[0])
    .filter((link) => link !== undefined);
}

/** The confirmation link in the last email sent to `to`. */
export function confirmLinkFrom(emails: readonly SentEmail[], to: string): string {
  return confirmLinksFrom(emails, to).at(-1)!;
}

/** Waits for the signature's confirmation page to say it is done: proving and sending take a while. */
export async function expectSigningDone(page: Page, timeout = 120_000): Promise<void> {
  await expect(page.locator("#done-message")).toHaveText(copy("confirm.done"), { timeout });
}

export const VALID_CC = "123456789ZZ1";
export const OTHER_CC = "987654321ZZ1";

/**
 * Reach the separate review and author-signing screens from a completed text step. The petition is
 * members-only unless `guests`: most flows here test signing with an account.
 */
export async function reviewForPublish(
  page: Page,
  slug: string,
  name = "Autora Exemplo",
  guests = false,
  chooseFields: (page: Page) => Promise<void> = async () => {},
): Promise<void> {
  if (!(await page.locator('[data-step="2"]').isVisible())) await page.click("#editor-next");
  await page.setChecked("#guest-signatures", guests);
  await page.fill("#slug", slug);
  await page.click("#editor-next");
  // The step changes once the server has checked the address.
  await page.locator('[data-step="3"]').waitFor();
  await chooseFields(page);
  await page.click("#editor-next");
  // A new account creates its public profile here; later petitions reuse it.
  await page.locator("#profile-new:visible, #profile-selected:visible").first().waitFor();
  if (await page.locator("#profile-new").isVisible()) {
    await page.fill("#author-name", name);
    await page.fill("#author-handle", `p-${slug}`.slice(0, 40).replace(/-+$/, ""));
    await page.fill("#author-contact", "autora@example.test");
  }
  await page.click("#preview");
  await page.locator("[data-step='5'] .signature-count").waitFor();
  // The review has its own page; the author's signature comes on the next one.
  await page.click("#to-sign");
  await page.locator("#author-fields").waitFor();
}

/**
 * An author with a new account (made in the editor, where accounts are made) publishes a short petition.
 * Leaves the page on the published petition; returns the account's recovery code.
 */
export async function publishSimplePetition(
  page: Page,
  slug: string,
  title: string,
  options: {
    guests?: boolean;
    /** On the step that chooses what signers are asked. */
    chooseFields?: (page: Page) => Promise<void>;
    /** On the author's own form, before publishing. */
    fillAuthorForm?: (page: Page) => Promise<void>;
  } = {},
): Promise<string> {
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  const recoveryCode = (await page.textContent("#recovery-code")) ?? "";
  await page.check("#recovery-saved");
  await page.click("#begin");
  await page.fill("#title", title);
  await page.fill("#summary", "Pedimos à Câmara que aja.");
  await page.locator(".section-title").first().fill("O pedido");
  await page.locator(".section-body").first().fill("Texto do pedido.");
  await page.fill("#recipient", "Câmara Municipal de Lisboa");
  await reviewForPublish(page, slug, "Autora Exemplo", options.guests ?? false, options.chooseFields);
  await page.fill("#author-fullName", "Teresa Autora");
  await page.fill("#author-identityDocument", VALID_CC);
  await options.fillAuthorForm?.(page);
  await page.check("#undertaking");
  await page.click("#publish");
  await page.waitForURL(`**/${slug}`);
  return recoveryCode;
}

/** Sets the device's shared record of its last identified request, for the route rules. */
export async function setLastIdentified(page: Page, at: number): Promise<void> {
  await page.evaluate(
    (time) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("petitions", 1);
        open.onsuccess = () => {
          const transaction = open.result.transaction("device", "readwrite");
          transaction.objectStore("device").put(time, "last-identified");
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        };
      }),
    at,
  );
}

/**
 * A first signature: create the account in the signing flow, confirm by email, open the link. The
 * identity is admitted on the click and the device keeps its copy of the account.
 */
export async function signByEmailFirstTime(
  page: Page,
  slug: string,
  name: string,
  email: string,
  fillExtra?: (page: Page) => Promise<void>,
): Promise<void> {
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", name);
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", OTHER_CC);
  await fillExtra?.(page);
  await page.check("#consent");
  await page.click("#continue");
  await page.click("#create-account");
  await page.fill("#email", email);
  await page.click("#submit");
  await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
  // The new account's recovery code comes at the end, once the signature is on its way.
  await expect(page.locator("#recovery-box")).toBeVisible();
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  await hook(page, "advance?minutes=255");
  await hook(page, "tick");
  const emails = (await hook(page, "emails", "GET")) as SentEmail[];
  await page.goto(confirmLinkFrom(emails, email));
  await expectSigningDone(page);
}

/** The petition page's received count, whether it shows as "N de M assinaturas" or "N assinaturas recebidas". */
export async function receivedCount(page: Page): Promise<number> {
  const figure = page.locator(".petition-info .count-figure").first();
  if (await figure.count()) return Number(await figure.getAttribute("data-count"));
  const text = await page.locator(".signature-count").first().innerText();
  return Number(/\d+/.exec(text)?.[0] ?? Number.NaN);
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/**
 * A test server of its own on a free port, for a spec that changes what every later spec would see or moves an
 * instance: its origin, and the process to stop. `env` is added to this process's.
 */
export async function startInstance(
  host: string,
  env: Record<string, string> = {},
): Promise<{ origin: string; server: ChildProcess }> {
  const port = await freePort();
  const server = spawn("node", ["tests/e2e/server.ts"], {
    env: { ...process.env, E2E_PORT: String(port), E2E_ORIGIN_HOST: host, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    server.once("exit", (code) => reject(new Error(`the instance on ${host}:${port} exited (${code})`)));
    server.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("e2e server on")) resolve();
    });
  });
  return { origin: `http://${host}:${port}`, server };
}
