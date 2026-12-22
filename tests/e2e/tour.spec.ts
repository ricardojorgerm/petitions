// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type Page } from "@playwright/test";
import { test, addAuthenticator, copy, publishSimplePetition } from "./support.ts";

// These browsers come to the site for the first time.
test.use({ tourSeen: false });

const tour = (page: Page) => page.getByRole("dialog", { name: copy("nav.how") });
/** Every text a page's sealed sample shows, from the page's start. */
async function recordSample(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const shown: string[] = [];
    Object.assign(window, { shownSamples: shown });
    document.addEventListener("DOMContentLoaded", () => {
      const sample = document.querySelector(".sealing-sample")!;
      shown.push(sample.textContent);
      new MutationObserver(() => shown.push(sample.textContent)).observe(sample, { childList: true, subtree: true });
    });
  });
  return () => page.evaluate(() => (window as unknown as { shownSamples: string[] }).shownSamples);
}

/** The sealed text a page's sample holds as the server sends it. */
const sealedText = async (page: Page, path: string) =>
  /class="sealing-sample"[^>]*>([^<]+)</.exec(await (await page.request.get(path)).text())![1]!;

/** The sample settles on its sealed text after showing, position by position, the typed name's letter, then glyphs. */
function expectPlayed(shown: string[], sealed: string) {
  const typed = copy("aside.example.name");
  expect(shown.at(-1)).toBe(sealed);
  for (const [position, letter] of [...typed].entries())
    expect(shown).toContain([...sealed].slice(0, position).join("") + letter);
  // Each position runs through glyphs before it settles.
  expect(shown.length).toBeGreaterThan(3 * [...sealed].length);
}

/** Back to the home page as a person would, through the header. */
const home = (page: Page) => Promise.all([page.waitForEvent("load"), page.locator(".site-header .brand").click()]);

test("the welcome tour opens by itself on a first visit to the home page, one same-sized step at a time", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT", viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto("/");
  await expect(tour(page)).toBeVisible();
  const heading = (key: string) => tour(page).getByRole("heading", { name: copy(key) });
  const next = tour(page).getByRole("button", { name: copy("explore.next"), exact: true });
  await expect(heading("tour.welcome")).toBeVisible();
  // The site's brand, as the header shows it.
  await expect(tour(page).locator(".brand")).toHaveText(copy("site.name"));
  await expect(next).toBeFocused();
  const box = await tour(page).boundingBox();
  const place = await next.boundingBox();

  await next.click();
  await expect(heading("tour.travels")).toBeVisible();
  await expect(heading("tour.welcome")).toBeHidden();
  // The keyboard stays on the button that moves on, in the same place, in a box of the same size.
  await expect(next).toBeFocused();
  expect(await tour(page).boundingBox()).toEqual(box);
  expect(await next.boundingBox()).toEqual(place);
  await page.keyboard.press("Enter");
  await expect(heading("tour.charge")).toBeVisible();
  // The site takes signatures by email, so the last step says so.
  await expect(tour(page).getByText(copy("tour.charge.email"))).toBeVisible();
  expect(await tour(page).boundingBox()).toEqual(box);

  await tour(page)
    .getByRole("button", { name: copy("tour.done") })
    .click();
  await expect(tour(page)).toBeHidden();
  // Once closed, it stays closed on this browser.
  await home(page);
  await expect(page.locator("#tour")).toHaveCount(1);
  await expect(tour(page)).toBeHidden();
  await context.close();
});

test("its second step's sealed sample plays as that step shows, and only for a visitor who did not ask for less motion", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  const shown = await recordSample(page);
  await page.goto("/");
  const sample = tour(page).locator(".sealing-sample");
  const sealed = await sealedText(page, "/");
  await expect(tour(page)).toBeVisible();
  // Waiting for its step, it shows nothing.
  await page.waitForLoadState("networkidle");
  expect((await shown()).at(-1)).toBe("\u00a0");
  await tour(page)
    .getByRole("button", { name: copy("explore.next"), exact: true })
    .click();
  // Screen readers hear the plain words, in the step's order, not the glyphs.
  await expect(tour(page)).toMatchAriaSnapshot(`
    - heading /${copy("tour.travels")}/
    - list:
      - listitem: ${copy("tour.travels.device")}
      - listitem: ${copy("tour.travels.site")}
      - listitem: ${copy("tour.travels.author")}
    - paragraph: ${copy("aside.example.typed")}
    - paragraph: ${copy("aside.example.name")}
    - paragraph: ${copy("aside.example.locked")}
    - paragraph: ${copy("aside.example.received")}
    - paragraph: ${copy("aside.example.scrambled")}
  `);
  await expect.poll(async () => (await shown()).slice(1).at(-1)).toBe(sealed);
  await expect(sample).toHaveText(sealed);
  expectPlayed(await shown(), sealed);
  await context.close();

  const still = await browser.newContext({ locale: "pt-PT", reducedMotion: "reduce" });
  const calm = await still.newPage();
  const asked: string[] = [];
  calm.on("request", (request) => asked.push(new URL(request.url()).pathname));
  const calmShown = await recordSample(calm);
  await calm.goto("/");
  await tour(calm)
    .getByRole("button", { name: copy("explore.next"), exact: true })
    .click();
  await calm.waitForLoadState("networkidle");
  await expect(tour(calm).locator(".sealing-sample")).toHaveText(sealed);
  expect(await calmShown()).toEqual([sealed]);
  expect(asked.filter((path) => path.includes("/tour-"))).toEqual([]);
  await still.close();
});

test("Skip, the close button and Escape each close it for good", async ({ browser }) => {
  for (const close of [
    (page: Page) =>
      tour(page)
        .getByRole("button", { name: copy("tour.skip") })
        .click(),
    (page: Page) =>
      tour(page)
        .getByRole("button", { name: copy("tour.close") })
        .click(),
    (page: Page) => page.keyboard.press("Escape"),
  ]) {
    const context = await browser.newContext({ locale: "pt-PT" });
    const page = await context.newPage();
    await page.goto("/");
    await expect(tour(page)).toBeVisible();
    await close(page);
    await expect(tour(page)).toBeHidden();
    await home(page);
    await expect(tour(page)).toBeHidden();
    await context.close();
  }
});

test("a petition page never opens it by itself, and its link does", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = "visita-guiada";
  await publishSimplePetition(page, slug, "Uma petição para conhecer o site");
  const visitor = await (await browser.newContext({ locale: "pt-PT" })).newPage();
  await visitor.goto(`/${slug}`);
  await expect(tour(visitor)).toBeHidden();
  await visitor.getByRole("link", { name: copy("tour.link") }).click();
  await expect(tour(visitor)).toBeVisible();
  await expect(visitor).toHaveURL(new RegExp(`/${slug}$`));
  await visitor.keyboard.press("Escape");
  await expect(tour(visitor)).toBeHidden();

  // The signing page's sealing example plays the same way, once its box has faded in.
  const signer = await (await browser.newContext({ locale: "pt-PT" })).newPage();
  const signerShown = await recordSample(signer);
  await signer.goto(`/${slug}/assinar`);
  const sealed = await sealedText(signer, `/${slug}/assinar`);
  await expect.poll(async () => (await signerShown()).slice(1).at(-1)).toBe(sealed);
  expectPlayed(await signerShown(), sealed);

  // Without JavaScript the link leads to the help page.
  const noScript = await (await browser.newContext({ locale: "pt-PT", javaScriptEnabled: false })).newPage();
  await noScript.goto(`/${slug}`);
  await noScript.getByRole("link", { name: copy("tour.link") }).click();
  await expect(noScript).toHaveURL(/\/ajuda$/);
  await context.close();
});
