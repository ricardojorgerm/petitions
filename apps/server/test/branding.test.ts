// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { createTranslator, NO_MODERATION, type Day, type PetitionSummary } from "@petitions/core";
import { BRAND } from "@petitions/core/brand";
import { randomBytes } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { openLog, publish, registerMember } from "@petitions/test-helpers/integration/actors";
import example from "../../../config/site.example.ts";
import { createApp } from "../src/app.ts";
import { brandCss } from "../src/brand-css.ts";
import { readBrandFiles, type BrandFiles } from "../src/brand-files.ts";
import { writeBrandIcons } from "../src/build/brand-icons.ts";
import { buildDependencies } from "../src/dependencies.ts";
import { settingsFromEnvironment } from "../src/start.ts";
import { homeView } from "../src/views/home.ts";
import { confirmationEmailHtml, emailImages } from "../src/views/email.ts";

const FONTS = new URL("../static/fonts/", import.meta.url).pathname;
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32"><style>.a{fill:#c0392b}</style><rect class="a" width="64" height="32"/></svg>`;
const SLUG = "marca-propria";
const en = createTranslator(
  "en",
  JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")),
);

let configs = 0;
/** The settings read from the example config with `site` set over it; the config is written into `folder`. */
const settings = (folder: string, site: Record<string, unknown>) => {
  const file = join(folder, `site-${configs++}.mjs`);
  writeFileSync(file, `export default ${JSON.stringify({ ...example, site: { ...example.site, ...site } })};`);
  return settingsFromEnvironment({ SERVER_SECRET: "A".repeat(43), CONFIG: file });
};

describe("the operator's logo, name font and colours", () => {
  let directory: string;
  let harness: TestHarness;
  let branded: ReturnType<typeof createApp>;
  let plain: ReturnType<typeof createApp>;
  let brand: BrandFiles;
  const app = (files?: BrandFiles) =>
    buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      ...(files && { brand: files }),
    }).then(createApp);

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "brand-"));
    writeFileSync(join(directory, "logo.svg"), LOGO);
    brand = readBrandFiles({ logo: "logo.svg", nameFont: join(FONTS, "PublicSans-Bold.ttf") }, directory);
    harness = await createHarness();
    const author = await registerMember(harness);
    await registerMember(harness);
    await openLog(harness);
    await publish(harness, author, { slug: SLUG });
    [branded, plain] = await Promise.all([app(brand), app()]);
  });
  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true });
    await harness.close();
  });

  it("are checked with the settings, which name a file they cannot use", async () => {
    await expect(settings(directory, { logo: join(directory, "missing.svg") })).rejects.toThrow(
      /^site\.logo: cannot read .*ENOENT/,
    );
    await expect(settings(directory, { logo: join(FONTS, "PublicSans-Bold.ttf") })).rejects.toThrow(
      /^site\.logo: .* is not an SVG/,
    );
    await expect(settings(directory, { nameFont: join(FONTS, "PublicSans-latin.woff2") })).rejects.toThrow(
      /^site\.nameFont: .* is not a TrueType font/,
    );
    const read = await settings(directory, {
      logo: join(directory, "logo.svg"),
      nameFont: join(FONTS, "PublicSans-Bold.ttf"),
    });
    expect(read.brand?.logo?.aspect).toBe(2);
    expect(read.brand?.nameFont?.family).toBe("Public Sans");
    // Without them, nothing is read; the example's colours are the stylesheet's own.
    expect((await settings(directory, {})).brand).toEqual({});
    await expect(settings(directory, { accentColor: "#e8b400" })).rejects.toThrow(
      /^site\.accentColor: button-text on accent in the light theme is 1\.92:1;.* at least 4\.5:1 \(WCAG AA\)/,
    );
    await expect(settings(directory, { panelColor: "#b0b8a8" })).rejects.toThrow(
      /^site\.panelColor: muted on tone in the light/,
    );
  });

  it("put the logo in the header and the tour, and the font on the name, through same-origin files", async () => {
    const page = await (await branded.request(`/${SLUG}?lang=en`)).text();
    const logo = /<img class="brand-mark" src="(\/logo\.svg\?v=[\w-]+)" alt="" \/>/.exec(page);
    expect(logo).not.toBeNull();
    expect(page.match(/class="brand-mark"/g)).toHaveLength(2);
    expect(page).not.toContain('rel="mask-icon"');
    const svg = await branded.request(logo![1]!);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await svg.text()).toBe(LOGO);

    const stylesheet = /<link rel="stylesheet" href="\/(brand\.css\?v=[^"]+)"/.exec(page)![1]!;
    const css = await (await branded.request(`/${stylesheet}`)).text();
    const font = /src: url\("(\/name-font\.ttf\?v=[\w-]+)"\)/.exec(css)![1]!;
    expect(css).toContain('--serif: "Public Sans", Georgia, serif');
    const ttf = await branded.request(font);
    expect(ttf.headers.get("content-type")).toBe("font/ttf");
    expect(new Uint8Array(await ttf.arrayBuffer())).toEqual(new Uint8Array(brand.nameFont!.ttf));
    // Page scripts draw the badge, the card and the flyer from the PNG and the same font file.
    expect(page).toContain(`"nameFont":{"src":"${font}","family":"Public Sans"}`);
    const png = /"logo":\{"src":"(\/logo\.png\?v=[\w-]+)","aspect":2\}/.exec(page)![1]!;
    expect((await branded.request(png)).headers.get("content-type")).toBe("image/png");
  });

  it("leave the built-in mark and font where the config names none", async () => {
    const page = await (await plain.request(`/${SLUG}?lang=en`)).text();
    expect(page).toMatch(/<svg class="brand-mark"[^>]*><rect class="brand-tile"/);
    expect(page).toContain('rel="mask-icon"');
    expect(page).not.toMatch(/brand\.css|"brand":/);
    expect((await plain.request("/logo.svg")).status).toBe(404);
  });

  it("draw the share card with the logo and the name's font", async () => {
    const [own, builtIn] = await Promise.all(
      [branded, plain].map((one) => one.request(`/${SLUG}/partilhar/preview.png?lang=en`)),
    );
    expect(own!.headers.get("content-type")).toBe("image/png");
    const [ownBytes, builtInBytes] = await Promise.all([own!.arrayBuffer(), builtIn!.arrayBuffer()]);
    expect(Buffer.from(ownBytes).equals(Buffer.from(builtInBytes))).toBe(false);
  });

  it("change only the name's typeface on the card when a name font is set", async () => {
    const preview = async (files?: BrandFiles) =>
      Buffer.from(await (await (await app(files)).request(`/${SLUG}/partilhar/preview.png?lang=en`)).arrayBuffer());
    // With the bundled wordmark font as the operator's own, the card comes out as it does without one.
    const own = readBrandFiles({ nameFont: join(FONTS, "LibreCaslonText-Bold.ttf") }, directory);
    expect((await preview(own)).equals(await preview())).toBe(true);
  });

  it("show the logo in emails as an attached PNG, never an SVG or a remote image", () => {
    const email = confirmationEmailHtml(en, "https://peticoes.test/confirmar#x", "signature", brand);
    expect(email).toMatch(/<img\s+src="cid:logo"\s+width="56"\s+height="28"/);
    expect(email).not.toContain("<svg");
    expect(email).toContain("font-family:'Public Sans',Georgia,serif");
    expect(confirmationEmailHtml(en, "https://peticoes.test/confirmar#x", "signature")).toContain("<svg");
  });

  it("turn both themes, the browser chrome, cards and emails to the config's three colours", async () => {
    const colours = { accentColor: "#7A2E52", pageColor: "#ffffff", panelColor: "#eeeeee" };
    const site = await app(readBrandFiles(colours, directory));
    const page = await (await site.request(`/${SLUG}?lang=en`)).text();
    const css = await (await site.request(/\/brand\.css\?v=[^"]+/.exec(page)![0])).text();
    const [light, deviceDark, chosenDark] = css.split("\n");
    expect(light).toMatch(/--accent: #7a2e52;.*--link: #7a2e52;.*--page: #ffffff;.*--tone: #eeeeee;/);
    // The dark theme follows the same colours, at its own lightness; success, warning and error colours stay.
    const darkPage = /--page: (#\w+);/.exec(chosenDark!)![1]!;
    expect(deviceDark).toContain(chosenDark!.slice(chosenDark!.indexOf("{") + 1, -1));
    expect(chosenDark).not.toMatch(/#7a2e52|#ffffff|#eeeeee|#242622|--ok|--warn|--error/);
    expect(page).toContain(`<meta name="theme-color" content="#7a2e52" data-light="#7a2e52" data-dark="${darkPage}">`);
    expect(page).toContain(`"colours":{"light":{"accent":"#7a2e52"`);
    const manifest = (await (await site.request("/site.webmanifest")).json()) as { theme_color: string };
    expect(manifest.theme_color).toBe("#7a2e52");
    const [own, builtIn] = await Promise.all(
      [site, plain].map(async (one) => (await one.request(`/${SLUG}/partilhar/preview.png?lang=en`)).arrayBuffer()),
    );
    expect(Buffer.from(own!).equals(Buffer.from(builtIn!))).toBe(false);
    const email = confirmationEmailHtml(
      en,
      "https://peticoes.test/confirmar#x",
      "signature",
      readBrandFiles(colours, directory),
    );
    expect(email).toContain("background:#7a2e52");
    expect(email).not.toContain("#355e43");
    // A colour the stylesheet already has changes nothing.
    expect(readBrandFiles({ accentColor: "#355E43" }, directory)).toEqual({});
  });

  it("draw a default site's icons, cards, badge and emails in the stylesheet's own colours", () => {
    const css = readFileSync(new URL("../static/style.css", import.meta.url), "utf8");
    const block = (selector: string) => css.slice(css.indexOf(`${selector} {`)).split("}")[0]!;
    for (const [theme, selector] of [
      ["light", ":root"],
      ["dark", ':root[data-theme="dark"]'],
    ] as const)
      for (const [key, value] of Object.entries(BRAND[theme])) {
        const token = new RegExp(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}: (#\\w+);`);
        expect(token.exec(block(selector))?.[1] ?? value, `${theme} ${key}`).toBe(value);
      }
  });

  it("make the tab and app icons from the logo", () => {
    const icons = mkdtempSync(join(tmpdir(), "icons-"));
    try {
      writeBrandIcons(icons, brand);
      expect(readFileSync(join(icons, "favicon.svg"), "utf8")).toBe(LOGO);
      for (const [file, side] of [
        ["favicon-32.png", 32],
        ["apple-touch-icon.png", 180],
        ["icon-maskable-512.png", 512],
      ] as const) {
        const png = readFileSync(join(icons, file));
        expect([png.readUInt32BE(16), png.readUInt32BE(20)], file).toEqual([side, side]);
      }
    } finally {
      rmSync(icons, { recursive: true, force: true });
    }
  });
});

describe("the operator's text font, name image, decorative images and small icon", () => {
  const svg = (width: number, height: number, fill: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${fill}"/></svg>`;
  const IMAGES = {
    nameImage: svg(96, 32, "#123456"),
    nameImageDark: svg(96, 32, "#fedcba"),
    receivedImage: svg(40, 40, "#00aa00"),
    footerImage: svg(320, 40, "#0000aa"),
    tipImage: svg(60, 40, "#aa00aa"),
    icon: svg(32, 32, "#aa0000"),
  };
  const textFont = { regular: join(FONTS, "PublicSans-Regular.ttf"), bold: join(FONTS, "PublicSans-Bold.ttf") };
  let own: string;
  let harness: TestHarness;
  let kitted: ReturnType<typeof createApp>;
  let plain: ReturnType<typeof createApp>;
  let brand: BrandFiles;
  const app = (files?: BrandFiles) =>
    buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      ...(files && { brand: files }),
    }).then(createApp);
  const text = async (site: ReturnType<typeof createApp>, path: string) => (await site.request(path)).text();
  const preview = async (site: ReturnType<typeof createApp>, file = "preview") =>
    Buffer.from(await (await site.request(`/${SLUG}/partilhar/${file}.png?lang=en`)).arrayBuffer());

  beforeAll(async () => {
    own = mkdtempSync(join(tmpdir(), "brand-kit-"));
    for (const [setting, content] of Object.entries(IMAGES)) writeFileSync(join(own, `${setting}.svg`), content);
    const files = Object.fromEntries(Object.keys(IMAGES).map((setting) => [setting, `${setting}.svg`]));
    brand = readBrandFiles({ ...files, textFont }, own);
    harness = await createHarness();
    const author = await registerMember(harness);
    await registerMember(harness);
    await openLog(harness);
    await publish(harness, author, { slug: SLUG });
    [kitted, plain] = await Promise.all([app(brand), app()]);
  });
  afterAll(async () => {
    rmSync(own, { recursive: true, force: true });
    await harness.close();
  });

  it("are checked with the settings, which name the one whose file cannot be used", async () => {
    for (const setting of [...Object.keys(IMAGES), "cardImage", "squareCardImage"]) {
      const others = setting === "nameImageDark" ? { nameImage: join(own, "nameImage.svg") } : {};
      await expect(settings(own, { ...others, [setting]: join(own, "missing.svg") }), setting).rejects.toThrow(
        new RegExp(`^site\\.${setting}: cannot read .*ENOENT`),
      );
      await expect(settings(own, { ...others, [setting]: textFont.bold }), setting).rejects.toThrow(
        new RegExp(`^site\\.${setting}: .* is not an SVG image`),
      );
    }
    await expect(settings(own, { nameImageDark: join(own, "nameImageDark.svg") })).rejects.toThrow(
      /^site\.nameImageDark: needs site\.nameImage/,
    );
    await expect(settings(own, { textFont: { ...textFont, bold: join(own, "missing.ttf") } })).rejects.toThrow(
      /^site\.textFont\.bold: cannot read .*ENOENT/,
    );
    await expect(
      settings(own, { textFont: { ...textFont, regular: join(FONTS, "PublicSans-latin.woff2") } }),
    ).rejects.toThrow(/^site\.textFont\.regular: .* is not a TrueType font/);
    await expect(
      settings(own, { textFont: { ...textFont, bold: join(FONTS, "LibreCaslonText-Bold.ttf") } }),
    ).rejects.toThrow(
      /^site\.textFont: the two files are of different families \("Public Sans", "Libre Caslon Text"\)/,
    );
    const read = await settings(own, { textFont, footerImage: join(own, "footerImage.svg") });
    expect(read.brand?.textFont?.family).toBe("Public Sans");
    expect(read.brand?.footerImage?.aspect).toBe(8);
  });

  it("show the name's image in place of the typed name, carrying the name, with the dark theme's beside it", async () => {
    const page = await text(kitted, `/${SLUG}?lang=en`);
    const name = harness.context.config.site.name;
    const alt = name.replace(/[()]/g, "\\$&");
    const light = new RegExp(
      `<img\\s+class="brand-name"\\s+src="(/name\\.svg\\?v=[\\w-]+)"\\s+alt="${alt}"\\s+width="300"\\s+height="100"`,
    );
    // In the header and in the tour.
    expect(page.match(new RegExp(light, "g"))).toHaveLength(2);
    expect(page).toMatch(
      new RegExp(`class="brand-name on-dark"\\s+src="/name-dark\\.svg\\?v=[\\w-]+"\\s+alt="${alt}"`),
    );
    expect(page).not.toContain('<span class="brand-name"');
    const served = await kitted.request(light.exec(page)![1]!);
    expect(served.headers.get("content-type")).toBe("image/svg+xml");
    expect(await served.text()).toBe(IMAGES.nameImage);
    // The dark theme's image shows only there: the stylesheet swaps the two.
    const css = await text(kitted, /\/brand\.css\?v=[^"]+/.exec(page)![0]);
    expect(css).toMatch(/:root\[data-theme="dark"\] :has\(\+ \.on-dark\) \{ display: none !important; \}/);
    expect(css).toMatch(/:root\[data-theme="light"\] \.on-dark[^{]*\{ display: none !important; \}/);
    expect(page).toMatch(/"nameImage":\{"src":"\/name\.png\?v=[\w-]+","aspect":3\}/);
    expect(await text(plain, `/${SLUG}?lang=en`)).toContain(`<span class="brand-name">${name}</span>`);
    expect((await plain.request("/name.svg")).status).toBe(404);
  });

  it("set all text in the text font, from same-origin files at both weights", async () => {
    const page = await text(kitted, `/${SLUG}?lang=en`);
    const css = await text(kitted, /\/brand\.css\?v=[^"]+/.exec(page)![0]);
    expect(css).toContain('html { font-family: "Public Sans", system-ui, sans-serif; }');
    const faces = [
      ...css.matchAll(/src: url\("(\/text-font(?:-bold)?\.ttf\?v=[\w-]+)"\) format\("truetype"\); font-weight: (\d+)/g),
    ];
    expect(faces.map((face) => face[2])).toEqual(["400", "700"]);
    const bold = await kitted.request(faces[1]![1]!);
    expect(bold.headers.get("content-type")).toBe("font/ttf");
    expect(new Uint8Array(await bold.arrayBuffer())).toEqual(new Uint8Array(readFileSync(textFont.bold)));
    expect(page).toContain(`"textFont":{"family":"Public Sans","regular":"${faces[0]![1]}","bold":"${faces[1]![1]}",`);
    // The bundled text font given as the operator's own draws the card as it is drawn without one.
    const same = await app(readBrandFiles({ textFont }, own));
    expect((await preview(same)).equals(await preview(plain))).toBe(true);
  });

  it("show the strip above the footer on every page, hidden from screen readers", async () => {
    const strip =
      /<img\s+class="footer-strip"\s+src="\/footer\.svg\?v=[\w-]+"\s+alt=""\s+width="800"\s+height="100"\s+aria-hidden="true" loading="lazy"\s*\/>\s*<footer class="site-footer">/;
    for (const path of [`/${SLUG}?lang=en`, "/", "/ajuda"]) expect(await text(kitted, path), path).toMatch(strip);
    expect(await text(plain, "/")).not.toContain("footer-strip");
  });

  it("show the received image in the completion block, with a still for a reader who asked for less motion", async () => {
    const block =
      /<div class="completion">\s*<picture class="received-image"\s*><source media="\(prefers-reduced-motion: reduce\)" srcset="(\/received\.png\?v=[\w-]+)" \/>\s*<img\s+src="\/received\.svg\?v=[\w-]+"\s+alt=""[^>]*\/><\/picture\s*>\s*<p class="notice[^>]*id="done-message"/;
    const confirm = await text(kitted, "/confirmar?lang=en");
    expect(confirm).toMatch(block);
    expect(await text(kitted, `/${SLUG}/assinar?lang=en`)).toMatch(block);
    // The still is a PNG of the image, 512 pixels high: sharp at the 256 it is shown at most, at two pixels a point.
    const still = Buffer.from(await (await kitted.request(block.exec(confirm)![1]!)).arrayBuffer());
    expect(still.subarray(1, 4).toString()).toBe("PNG");
    expect([still.readUInt32BE(16), still.readUInt32BE(20)]).toEqual([512, 512]);
    // It takes the drawn tick's place, and appears only once the signature is received.
    const css = await text(kitted, /\/brand\.css\?v=[^"]+/.exec(await text(kitted, "/confirmar"))![0]);
    expect(css).toContain('.signing-flow[data-phase="received"] .received-image { display: block; }');
    expect(css).toContain(".signing-flow:has(.received-image) .completion-check { display: none; }");
    const builtIn = await text(plain, "/confirmar?lang=en");
    expect(builtIn).toMatch(/<div class="completion">\s*<p class="notice ok hidden" id="done-message"/);
    expect(builtIn).not.toContain("received-image");
  });

  it("head a writing tip in the editor's side column with the tip image, and give no tip without one", async () => {
    const image = '<img\\s+class="tip-image"\\s+src="/tip\\.svg\\?v=[\\w-]+"\\s+alt=""[^>]*/>';
    expect(await text(kitted, "/criar?lang=en")).toMatch(
      new RegExp(`<div class="writing-tip">\\s*${image}\\s*<h2>What do you want to change\\?</h2>`),
    );
    expect(await text(plain, "/criar?lang=en")).not.toContain("writing-tip");
  });

  it("give the footer and the home page's headline grounds of their own, their text readable on them", async () => {
    const grounded = (await settings(own, { palette: { navy: "#0d234b" }, footerColor: "navy", bandColor: "#ddefff" }))
      .brand!;
    const site = await app(grounded);
    const css = await text(site, /\/brand\.css\?v=[^"]+/.exec(await text(site, "/?lang=en"))![0]);
    expect(css).toMatch(/\.site-footer \{ --text: #ffffff;[^}]*--tone: #0d234b;/);
    expect(css).toContain("--band: #ddefff;");
    // The band is the light theme's alone.
    expect(css).toContain(':root[data-theme="dark"] { --band: transparent; }');
    // A pale footer takes the text colour instead of white.
    expect(brandCss((await settings(own, { footerColor: "#ddefff" })).brand!, {})).toMatch(
      /\.site-footer \{ --text: #2c302a;/,
    );
    await expect(settings(own, { bandColor: "#355e43" })).rejects.toThrow(/site\.bandColor: text on #355e43 is/);
    await expect(settings(own, { footerColor: "#808080" })).rejects.toThrow(/site\.footerColor: text on #808080 is/);
  });

  it("set the sky image behind the pages, with the dark theme's own, and leave share cards as they are", async () => {
    for (const one of ["sky", "night"]) writeFileSync(join(own, `${one}.svg`), LOGO);
    const { brand: read } = await settings(own, {
      skyImage: join(own, "sky.svg"),
      skyImageDark: join(own, "night.svg"),
    });
    const site = await app(read);
    const css = await text(site, /\/brand\.css\?v=[^"]+/.exec(await text(site, "/?lang=en"))![0]);
    expect(css).toMatch(/:root \{ --sky: url\("\/sky\.svg\?v=[\w-]+"\); \}/);
    expect(css).toMatch(/:root\[data-theme="dark"\] \{ --sky: url\("\/sky-dark\.svg\?v=[\w-]+"\); \}/);
    expect((await site.request("/sky.svg")).headers.get("content-type")).toBe("image/svg+xml");
    expect((await preview(site)).equals(await preview(plain))).toBe(true);
    await expect(settings(own, { skyImage: "gone.svg" })).rejects.toThrow(/site\.skyImage: cannot read/);
  });

  it("tint the lines and tracks with the accent where the panels are white, in both themes", async () => {
    const { colours } = (await settings(own, { accentColor: "#204789", panelColor: "#ffffff" })).brand!;
    const channel = (colour: string, at: number) => parseInt(colour.slice(at, at + 2), 16);
    for (const theme of ["light", "dark"] as const)
      for (const name of ["border", "border-strong", "track"]) {
        const colour = colours!.themes[theme][name]!;
        expect(channel(colour, 5) - channel(colour, 1), `${name}, ${theme}`).toBeGreaterThan(15);
      }
  });

  it("draw the name's image on both share cards, and the strip on the wide one only", async () => {
    const [wide, square] = [await preview(plain), await preview(plain, "preview-square")];
    const named = await app(readBrandFiles({ nameImage: "nameImage.svg" }, own));
    expect((await preview(named)).equals(wide)).toBe(false);
    expect((await preview(named, "preview-square")).equals(square)).toBe(false);
    const footed = await app(readBrandFiles({ footerImage: "footerImage.svg" }, own));
    expect((await preview(footed)).equals(wide)).toBe(false);
    expect((await preview(footed, "preview-square")).equals(square)).toBe(true);
    // Page scripts draw the same strip on their cards and the flyer, from its PNG.
    const png = /"footerImage":\{"src":"(\/footer\.png\?v=[\w-]+)","aspect":8\}/.exec(
      await text(kitted, `/${SLUG}?lang=en`),
    );
    expect((await kitted.request(png![1]!)).headers.get("content-type")).toBe("image/png");
  });

  it("show the name's image for dark surfaces in emails, as an attached PNG that carries the name", () => {
    const email = confirmationEmailHtml(en, "https://peticoes.test/confirmar#x", "signature", brand);
    expect(email).toMatch(
      new RegExp(`<img\\s+src="cid:nameImage"\\s+width="84"\\s+height="28"\\s+alt="${en.t("site.name")}"`),
    );
    expect(email).not.toContain("Georgia,serif");
    expect(emailImages(brand)).toEqual([
      { cid: "nameImage", filename: "nameImage.png", content: brand.nameImageDark!.png },
    ]);
    // A site with one image of its name shows that one.
    const { nameImageDark: _, ...one } = brand;
    expect(emailImages(one)[0]!.content).toBe(brand.nameImage!.png);
    expect(emailImages({})).toEqual([]);
  });

  it("show the logo for dark surfaces beside the logo, for the dark theme, and on a dark card", async () => {
    writeFileSync(join(own, "logo.svg"), svg(32, 32, "#123456"));
    writeFileSync(join(own, "logo-dark.svg"), svg(32, 32, "#fedcba"));
    const light = readBrandFiles({ logo: "logo.svg" }, own);
    const both = readBrandFiles({ logo: "logo.svg", logoDark: "logo-dark.svg" }, own);
    const site = await app(both);
    const page = await text(site, `/${SLUG}?lang=en`);
    expect(page).toMatch(
      /<img class="brand-mark" src="\/logo\.svg\?v=[\w-]+" alt="" \/><img class="brand-mark on-dark" src="(\/logo-dark\.svg\?v=[\w-]+)" alt=""/,
    );
    expect(await text(site, /\/brand\.css\?v=[^"]+/.exec(page)![0])).toContain(":has(+ .on-dark)");
    // The built-in card is on the accent, a dark surface; so is the email's header.
    expect((await preview(site)).equals(await preview(await app(light)))).toBe(false);
    expect(emailImages(both)[0]!.content).toBe(both.logoDark!.png);
    await expect(settings(own, { logoDark: join(own, "logo-dark.svg") })).rejects.toThrow(
      /^site\.logoDark: needs site\.logo/,
    );
  });

  it("warn of an image that does not stand out where it is shown, naming the setting and the surface", async () => {
    writeFileSync(join(own, "navy.svg"), svg(32, 32, "#0d234b"));
    writeFileSync(join(own, "pale.svg"), svg(32, 32, "#ddefff"));
    const dark = { cardTones: { dark: { background: "#10264f" } } };
    const warnings = async (site: Record<string, unknown>) =>
      (await settings(own, { ...dark, ...site })).brand?.warnings ?? [];
    const alone = await warnings({ logo: join(own, "navy.svg") });
    expect(alone).toContain(
      "site.logo: low contrast on the wide card (#10264f); add site.logoDark or adjust the image",
    );
    expect(alone.filter((line) => line.includes("light theme"))).toEqual([]);
    // The image for dark surfaces is the one measured there.
    const paired = await warnings({ logo: join(own, "navy.svg"), logoDark: join(own, "pale.svg") });
    expect(paired).toEqual([]);
    // An image for dark surfaces that does not stand out on them is named itself.
    const wrong = await warnings({ logo: join(own, "navy.svg"), logoDark: join(own, "navy.svg") });
    expect(wrong).toContain("site.logoDark: low contrast on the wide card (#10264f); adjust the image");
    // An illustration is measured on its card.
    expect(await warnings({ cardImage: join(own, "navy.svg") })).toEqual([
      "site.cardImage: low contrast on the wide card (#10264f); adjust the image",
      "site.cardImage: low contrast on the square card (#10264f); adjust the image",
    ]);
    expect(await warnings({ cardImage: join(own, "pale.svg") })).toEqual([]);
    expect((await settings(own, {})).brand?.warnings).toBeUndefined();
  });

  it("refuse a tone no text reads on, and a highlight that does not read on its tone, naming the setting", async () => {
    await expect(settings(own, { cardTones: { light: { background: "#7a7a7a" } } })).rejects.toThrow(
      /^site\.cardTones\.light\.background: text on it is [\d.]+:1/,
    );
    await expect(settings(own, { cardTones: { dark: { background: "#7a7a7a" } } })).rejects.toThrow(
      /^site\.cardTones\.dark\.background: /,
    );
    await expect(
      settings(own, { cardTones: { dark: { background: "#0d234b", highlight: "#204789" } } }),
    ).rejects.toThrow(/^site\.cardTones\.dark\.highlight: on #0d234b it is [\d.]+:1/);
    await expect(settings(own, { cardTones: { light: { background: "#ddefff", text: "#8aa0c0" } } })).rejects.toThrow(
      /^site\.cardTones\.light\.text: on #ddefff it is [\d.]+:1, and needs at least 4\.5:1/,
    );
    // A tone's own text colour is the one its cards are written in.
    const written = await settings(own, {
      cardTones: { light: { background: "#ddefff", text: "#0d234b" } },
      cardTone: { wide: "light" },
    });
    expect(written.brand?.cards?.wide).toMatchObject({ ink: "#0d234b", highlight: "#0d234b" });
    // Each tone's text is the colour that reads on it; a tone's highlight is the text colour where it sets none.
    const { brand: read } = await settings(own, {
      cardTones: { light: { background: "#ddefff" }, dark: { background: "#0d234b", highlight: "#ffb52e" } },
      cardTone: { wide: "light" },
    });
    expect(read?.cards?.wide).toMatchObject({ background: "#ddefff", dark: false, highlight: read?.cards?.wide.ink });
    expect(read?.cards?.wide.ink).not.toBe("#ffffff");
    expect(read?.cards?.square).toMatchObject({ background: "#0d234b", ink: "#ffffff", highlight: "#ffb52e" });
  });

  it("take a colour by its name in the palette, and refuse a name the palette lacks, naming the setting", async () => {
    const palette = { sea: "#0d234b", sun: "#ffb52e", wine: "#7a2e52" };
    const named = await settings(own, {
      palette,
      accentColor: "wine",
      cardTones: { dark: { background: "sea", highlight: "sun" } },
    });
    const hex = await settings(own, {
      accentColor: "#7a2e52",
      cardTones: { dark: { background: "#0d234b", highlight: "#ffb52e" } },
    });
    expect(named.brand?.colours?.drawn.light.accent).toBe("#7a2e52");
    expect(named.brand?.colours).toEqual(hex.brand?.colours);
    expect(named.brand?.cards).toEqual(hex.brand?.cards);
    await expect(settings(own, { palette, pageColor: "sand" })).rejects.toThrow(
      /^site\.pageColor: "sand" is not in site\.palette/,
    );
    await expect(settings(own, { cardTones: { dark: { highlight: "sun" } } })).rejects.toThrow(
      /^site\.cardTones\.dark\.highlight: "sun" is not in site\.palette/,
    );
    // The contrast checks run on the colours the names stand for.
    await expect(
      settings(own, { palette: { fog: "#7a7a7a" }, cardTones: { light: { background: "fog" } } }),
    ).rejects.toThrow(/^site\.cardTones\.light\.background: text on it/);
    // A palette nothing names changes nothing.
    expect((await settings(own, { palette })).brand).toEqual((await settings(own, {})).brand);
  });

  it("draw each card in its tone, with its illustration and without the parts the settings leave out", async () => {
    writeFileSync(join(own, "card.svg"), svg(40, 40, "#aa5500"));
    writeFileSync(join(own, "square.svg"), svg(40, 40, "#0055aa"));
    const [wide, square] = [await preview(plain), await preview(plain, "preview-square")];
    const cards = async (site: Parameters<typeof readBrandFiles>[0]) => {
      const drawn = await app(readBrandFiles(site, own));
      return [await preview(drawn), await preview(drawn, "preview-square")] as const;
    };
    const tones = { cardTones: { light: { background: "#ddefff" }, dark: { highlight: "#ffb52e" } } };
    const shown = { count: true, deadline: true, author: true };
    for (const site of [
      { cardTone: { wide: "light", square: "light" } },
      tones,
      { cardImage: "card.svg" },
      { cardShows: { ...shown, count: false } },
      { cardShows: { ...shown, deadline: false } },
      { cardShows: { ...shown, author: false } },
    ] as const) {
      const [ownWide, ownSquare] = await cards(site);
      expect(ownWide.equals(wide), JSON.stringify(site)).toBe(false);
      expect(ownSquare.equals(square), JSON.stringify(site)).toBe(false);
    }
    for (const site of [{ cardTone: { square: "light" } }, { squareCardImage: "square.svg" }] as const) {
      const [ownWide, ownSquare] = await cards(site);
      expect(ownWide.equals(wide), JSON.stringify(site)).toBe(true);
      expect(ownSquare.equals(square), JSON.stringify(site)).toBe(false);
    }
    // Each card is drawn in its own tone, and the square card has the wide card's illustration unless it has its own.
    const [, shared] = await cards({ ...tones, cardImage: "card.svg" });
    expect((await cards({ ...tones, cardImage: "card.svg", squareCardImage: "square.svg" }))[1].equals(shared)).toBe(
      false,
    );
    expect((await cards({ ...tones, cardImage: "card.svg", cardTone: { square: "light" } }))[1].equals(shared)).toBe(
      false,
    );
    // A tone's own text colour changes the words of the cards in that tone, and of no other.
    const lit = { cardTone: { wide: "light" }, cardTones: { light: { background: "#ddefff" } } } as const;
    const [litWide, litSquare] = await cards(lit);
    const [inkWide, inkSquare] = await cards({
      ...lit,
      cardTones: { light: { background: "#ddefff", text: "#0d234b" } },
    });
    expect(inkWide.equals(litWide)).toBe(false);
    expect(inkSquare.equals(litSquare)).toBe(true);
    // Page scripts draw the wide card with the same illustration, from its PNG.
    const page = await text(await app(readBrandFiles({ cardImage: "card.svg" }, own)), `/${SLUG}?lang=en`);
    expect(page).toMatch(
      /"image":\{"src":"\/card\.png\?v=[\w-]+","aspect":1,"x":712,"y":32,"height":456,"beside":true\}/,
    );
  });

  it("show the dark theme its own tip, received and footer images, each after the one it stands in for", async () => {
    const dark = Object.fromEntries(
      (["tipImage", "receivedImage", "footerImage"] as const).map((one) => {
        writeFileSync(join(own, `${one}Dark.svg`), IMAGES[one].replace(/fill="#\w+"/, 'fill="#eeeeee"'));
        return [`${one}Dark`, `${one}Dark.svg`];
      }),
    );
    const light = Object.fromEntries(Object.keys(IMAGES).map((setting) => [setting, `${setting}.svg`]));
    const site = await app(readBrandFiles({ ...light, ...dark }, own));
    const home = await text(site, "/?lang=en");
    expect(await text(site, "/criar?lang=en")).toMatch(
      /<img\s+class="tip-image"\s+src="\/tip\.svg[^>]*\/><img\s+class="tip-image on-dark"\s+src="\/tip-dark\.svg/,
    );
    expect(home).toMatch(
      /<img\s+class="footer-strip"\s+src="\/footer\.svg[^>]*\/><img\s+class="footer-strip on-dark"\s+src="\/footer-dark\.svg[^>]*\/>\s*<footer/,
    );
    // They are files, not pages: ?lang leaves no cookie, and none counts as a page opened.
    for (const name of ["tip", "received", "footer"])
      for (const file of [`${name}.svg`, `${name}-dark.svg`]) {
        const answer = await site.request(`https://peticoes.test/${file}?lang=en`);
        expect([answer.status, answer.headers.get("set-cookie")], file).toEqual([200, null]);
      }
    // Both received images have their own still.
    expect(await text(site, "/confirmar?lang=en")).toMatch(
      /<picture class="received-image"\s*><source[^>]*srcset="\/received\.png[^<]*<img[^>]*><\/picture\s*><picture class="received-image on-dark"\s*><source media="\(prefers-reduced-motion: reduce\)" srcset="\/received-dark\.png[^<]*<img\s+src="\/received-dark\.svg/,
    );
    expect(await text(site, /\/brand\.css\?v=[^"]+/.exec(home)![0])).toContain(":has(+ .on-dark)");
    expect(await text(kitted, "/?lang=en")).not.toContain("tip-dark");
    for (const one of ["tipImage", "receivedImage", "footerImage"]) {
      await expect(settings(own, { [`${one}Dark`]: join(own, `${one}Dark.svg`) })).rejects.toThrow(
        new RegExp(`^site\\.${one}Dark: needs site\\.${one}`),
      );
      await expect(
        settings(own, { [one]: join(own, `${one}.svg`), [`${one}Dark`]: join(FONTS, "PublicSans-Bold.ttf") }),
      ).rejects.toThrow(new RegExp(`^site\\.${one}Dark: .* is not an SVG image`));
    }
  });

  it("draw the dark footer image along the foot of a wide card in a dark tone, and the light one on a light tone", async () => {
    writeFileSync(join(own, "night.svg"), svg(320, 40, "#101040"));
    const strips = { footerImage: join(own, "footerImage.svg"), footerImageDark: join(own, "night.svg") };
    const foot = async (site: Record<string, unknown>) =>
      (await settings(own, { ...strips, ...site })).brand?.cards?.wide.foot;
    expect(await foot({})).toBe("footerImageDark");
    expect(await foot({ cardTone: { wide: "light" } })).toBe("footerImage");
    expect((await settings(own, { footerImage: strips.footerImage })).brand?.cards?.wide.foot).toBe("footerImage");
    // Page scripts get both PNGs: the flyer takes the one for its own tone.
    const page = await text(await app((await settings(own, strips)).brand), `/${SLUG}?lang=en`);
    expect(page).toMatch(/"footerImageDark":\{"src":"\/footer-dark\.png\?v=[\w-]+","aspect":8\}/);
  });

  it("say where a tip or received image does not stand out from the page, in either theme", async () => {
    writeFileSync(join(own, "ink.svg"), svg(40, 40, "#1a1c1a"));
    writeFileSync(join(own, "chalk.svg"), svg(40, 40, "#f4f4f0"));
    const warnings = async (site: Record<string, unknown>) => (await settings(own, site)).brand?.warnings ?? [];
    expect(await warnings({ tipImage: join(own, "ink.svg") })).toEqual([
      "site.tipImage: low contrast on the dark theme page (#242622); add site.tipImageDark or adjust the image",
    ]);
    expect(await warnings({ tipImage: join(own, "ink.svg"), tipImageDark: join(own, "chalk.svg") })).toEqual([]);
    expect(await warnings({ receivedImage: join(own, "chalk.svg") })).toEqual([
      "site.receivedImage: low contrast on the light theme page (#f8f7f2); adjust the image",
    ]);
    expect(await warnings({ receivedImage: join(own, "ink.svg"), receivedImageDark: join(own, "ink.svg") })).toEqual([
      "site.receivedImageDark: low contrast on the dark theme page (#242622); adjust the image",
    ]);
  });

  it("set the light theme's text and muted text by the text colour, refused by name where it does not read", async () => {
    const css = async (site: Record<string, unknown>) => (await settings(own, site)).brand?.colours?.css ?? "";
    const navy = await css({ textColor: "navy", palette: { navy: "#0d234b" } });
    const [light, dark] = [navy.split("\n")[0]!, navy.split("\n")[2]!];
    expect(light).toContain("--text: #0d234b;");
    expect(light).toMatch(/--muted: #[0-9a-f]{6};/);
    // The dark theme keeps its text, and nothing but text changes.
    expect(dark).toBe(':root[data-theme="dark"] { }');
    expect(light.match(/--[\w-]+:/g)).toEqual(["--text:", "--muted:"]);
    expect(await css({})).toBe("");
    expect(await css({ accentColor: "#204789" })).not.toContain("--text:");
    await expect(settings(own, { textColor: "#8a8f99" })).rejects.toThrow(
      /^site\.textColor: text on page in the light theme is [\d.]+:1/,
    );
    await expect(settings(own, { textColor: "#0d234b", panelColor: "#16306a" })).rejects.toThrow(
      /site\.textColor and site\.panelColor: text on tone in the light theme/,
    );
    await expect(settings(own, { textColor: "navy" })).rejects.toThrow(
      /^site\.textColor: "navy" is not in site\.palette/,
    );
  });

  it("take tones by any name, a tone being dark by its background, and refuse a tone the site lacks by name", async () => {
    const tones = {
      cardTones: { paper: { background: "#f2f7fc", highlight: "#204789" }, night: { background: "#0d234b" } },
    };
    const { brand: read } = await settings(own, { ...tones, cardTone: { wide: "paper", square: "night" } });
    expect(read?.cards?.wide).toMatchObject({ background: "#f2f7fc", dark: false, highlight: "#204789" });
    expect(read?.cards?.square).toMatchObject({ background: "#0d234b", dark: true, ink: "#ffffff" });
    // The built-in names keep their backgrounds, and a pale background under the name "dark" is not a dark surface.
    const { brand: named } = await settings(own, { cardTones: { dark: { background: "#ddefff" } } });
    expect(named?.cards?.wide).toMatchObject({ background: "#ddefff", dark: false });
    expect((await settings(own, { cardTone: { wide: "light", square: "dark" } })).brand?.cards?.square.dark).toBe(true);
    await expect(settings(own, { ...tones, cardTone: { flyer: "sand" } })).rejects.toThrow(
      /^site\.cardTone\.flyer: "sand" is not a tone of site\.cardTones/,
    );
    await expect(settings(own, { cardTones: { sand: { highlight: "#204789" } } })).rejects.toThrow(
      /^site\.cardTones\.sand\.background: /,
    );
    // A tone no card uses is checked too.
    await expect(settings(own, { cardTones: { fog: { background: "#7a7a7a" } } })).rejects.toThrow(
      /^site\.cardTones\.fog\.background: text on it/,
    );
    await expect(settings(own, { cardTones: { Paper: { background: "#f2f7fc" } } })).rejects.toThrow(/cardTones/);
  });

  it("put the flyer on paper of the tone the site names for it, and in bands of the dark tone without", async () => {
    const tones = { cardTones: { paper: { background: "#f2f7fc" } } };
    expect((await settings(own, { ...tones, cardTone: { flyer: "paper" } })).brand?.flyer).toMatchObject({
      background: "#f2f7fc",
      paper: true,
    });
    expect((await settings(own, tones)).brand?.flyer).toMatchObject({ paper: false, dark: true });
    expect((await settings(own, {})).brand?.flyer).toBeUndefined();
  });

  it("write the strip's row on a band in the accent, in the colour of a button's text", async () => {
    const { brand: read } = await settings(own, { footerImage: join(own, "footerImage.svg"), accentColor: "#204789" });
    expect(read?.cards?.wide).toMatchObject({ band: "#204789", highlight: "#ffffff", foot: "footerImage" });
    expect(read?.cards?.square.foot).toBeUndefined();
  });

  it("round corners by one radius, and leave the stylesheet's square ones without the setting", async () => {
    const css = async (site: Record<string, unknown>) => {
      const drawn = await app((await settings(own, site)).brand);
      const page = await text(drawn, `/${SLUG}?lang=en`);
      const sheet = /\/brand\.css\?v=[^"]+/.exec(page);
      return sheet ? text(drawn, sheet[0]) : "";
    };
    const round = await css({ cornerRadius: 6 });
    expect(round).toContain(":root { --radius: 6px; }");
    expect(round).toMatch(/\.notice, \.card[^{]*\{ border-radius: var\(--radius\); \}/);
    expect(await css({})).toBe("");
    expect(await css({ cornerRadius: 0 })).toContain("--radius: 0px");
    for (const cornerRadius of [-1, 17, "6px"])
      await expect(settings(own, { cornerRadius })).rejects.toThrow(/site\.cornerRadius must be from 0 to 16/);
  });

  it("fill the header's create button where the site asks for it, and leave it outlined otherwise", async () => {
    expect(brandCss({}, {}, { createButton: "solid" })).toMatch(
      /\.site-header \.nav-create,[^{]*\{ background: var\(--accent\); color: var\(--button-text\); \}/,
    );
    expect(brandCss({}, {}, { createButton: "outlined" })).toBe("");
    await expect(settings(own, { createButton: "round" })).rejects.toThrow(/site\.createButton must be/);
  });

  it("set the leading petition apart on the home page where the site asks for it, and list the others with their goals", async () => {
    const row = (slug: string): PetitionSummary => ({
      id: slug,
      slug,
      title: slug,
      summary: "",
      state: "open",
      closesOn: "2026-12-01" as Day,
      adhesionEndsOn: null,
      publishedOn: null,
      moderation: NO_MODERATION,
      submissionCount: 5,
      milestones: [10],
    });
    const home = (layout: "list" | "featured", text = "") =>
      homeView(
        en,
        {
          params: { text, status: "open", order: "momentum", page: 1 },
          total: 2,
          pageSize: 20,
          rows: [row("first"), row("second")],
          today: "2026-11-01" as Day,
          snapshotDay: null,
        },
        layout,
      ).value;
    const featured = home("featured");
    expect(featured).toMatch(/<ul class="petition-cards with-featured">/);
    expect(featured.match(/class="card-kicker"/g)).toHaveLength(1);
    expect(featured.match(/class="meter-wrap"/g)).toHaveLength(2);
    // A search features nothing.
    expect(home("featured", "school")).not.toContain("card-kicker");
    const list = home("list");
    expect(list).not.toContain("card-kicker");
    expect(list.match(/class="meter-wrap"/g)).toHaveLength(1);
    await expect(settings(own, { exploreLayout: "grid" })).rejects.toThrow(/site\.exploreLayout must be/);
  });

  it("open the boxes onto the page where the site asks for it, a line beside each side column", async () => {
    const open = brandCss({ cornerRadius: 6 }, {}, { panels: "open" });
    expect(open).toMatch(/\.petition-info,[^{]*\{[^}]*background: transparent; \}/);
    expect(open).toMatch(/\.petition > \.petition-sidebar,[^{]*\{[^}]*border-inline-start: 1px solid/);
    // The lines that take the boxes' place are straight, whatever the site's corners.
    expect(open.lastIndexOf("border-radius: 0;")).toBeGreaterThan(open.lastIndexOf("border-radius: var(--radius);"));
    expect(brandCss({}, {}, { panels: "filled" })).toBe("");
    await expect(settings(own, { panels: "glass" })).rejects.toThrow(/site\.panels must be/);
  });

  it("scale the logo beside the name in the header, the tour and emails, and not without the setting", async () => {
    writeFileSync(join(own, "logo.svg"), LOGO);
    const scaled = (await settings(own, { logo: join(own, "logo.svg"), logoScale: 1.5 })).brand!;
    const level = (await settings(own, { logo: join(own, "logo.svg") })).brand!;
    const page = await text(await app(scaled), `/${SLUG}?lang=en`);
    const css = await text(await app(scaled), /\/brand\.css\?v=[^"]+/.exec(page)![0]);
    expect(css).toContain(".brand .brand-mark { width: calc(var(--brand-mark-size) * 1.5);");
    expect(await text(await app(level), `/${SLUG}?lang=en`)).not.toContain("brand.css");
    // The logo is 64 by 32: 28 pixels high in an email, 42 at one and a half.
    const email = (files: BrandFiles) =>
      confirmationEmailHtml(en, "https://peticoes.test/confirmar#x", "signature", files);
    expect(email(level)).toMatch(/<img\s+src="cid:logo"\s+width="56"\s+height="28"/);
    expect(email(scaled)).toMatch(/<img\s+src="cid:logo"\s+width="84"\s+height="42"/);
    for (const logoScale of [0.2, 4, "big"])
      await expect(settings(own, { logoScale })).rejects.toThrow(/site\.logoScale must be from 0\.5 to 3/);
  });

  it("set headings and titles in the text font's heading weight and spacing, each only where it is set", async () => {
    const headings = async (heading: Record<string, unknown>) => {
      const { brand: read } = await settings(own, { textFont: { ...textFont, ...heading } });
      const drawn = await app(read);
      const page = await text(drawn, `/${SLUG}?lang=en`);
      const css = await text(drawn, /\/brand\.css\?v=[^"]+/.exec(page)![0]);
      return { rule: /h1, h2, h3[^{]*\{ ([^}]*)\}/.exec(css)?.[1], title: /"title":"([^"]+)"/.exec(page)![1], drawn };
    };
    const both = await headings({ headingWeight: 700, headingTracking: -0.035 });
    expect(both.rule).toBe("font-weight: 700; letter-spacing: -0.035em; ");
    expect(both.title).toBe("font-weight:700;letter-spacing:-0.035em");
    expect((await headings({ headingWeight: 500 })).rule).toBe("font-weight: 500; ");
    expect((await headings({ headingTracking: -0.02 })).rule).toBe("letter-spacing: -0.02em; ");
    // Unset, pages keep the stylesheet's headings and cards their bold titles.
    const unset = await headings({});
    expect(unset.rule).toBeUndefined();
    expect((await preview(unset.drawn)).equals(await preview(kitted))).toBe(false);
    expect((await preview(unset.drawn)).equals(await preview(await app(readBrandFiles({ textFont }, own))))).toBe(true);
    expect((await preview(both.drawn)).equals(await preview(unset.drawn))).toBe(false);
    await expect(settings(own, { textFont: { ...textFont, headingWeight: 900 } })).rejects.toThrow(
      /site\.textFont\.headingWeight must be a weight from 400 to 800/,
    );
    await expect(settings(own, { textFont: { ...textFont, headingTracking: 0.1 } })).rejects.toThrow(
      /site\.textFont\.headingTracking must be from -0\.05 to 0/,
    );
  });

  it("make the tab's icon and the icons up to 64 pixels from the small mark, the larger ones from the logo", () => {
    writeFileSync(join(own, "logo.svg"), LOGO);
    const icons = (site: { logo?: string; icon?: string }) => {
      const folder = mkdtempSync(join(tmpdir(), "icons-"));
      try {
        writeBrandIcons(folder, readBrandFiles(site, own));
        const files = ["favicon.svg", "favicon-16.png", "favicon-32.png", "icon-192.png", "apple-touch-icon.png"];
        return Object.fromEntries(files.map((file) => [file, readFileSync(join(folder, file)).toString("base64")]));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    };
    const [both, logoOnly, iconOnly, builtIn] = [
      icons({ logo: "logo.svg", icon: "icon.svg" }),
      icons({ logo: "logo.svg" }),
      icons({ icon: "icon.svg" }),
      icons({}),
    ];
    expect(Buffer.from(both["favicon.svg"]!, "base64").toString()).toBe(IMAGES.icon);
    expect(both["favicon.svg"]).toBe(iconOnly["favicon.svg"]);
    for (const small of ["favicon-16.png", "favicon-32.png"]) {
      expect(both[small], small).toBe(iconOnly[small]);
      expect(both[small], small).not.toBe(logoOnly[small]);
    }
    for (const large of ["icon-192.png", "apple-touch-icon.png"]) {
      expect(both[large], large).toBe(logoOnly[large]);
      expect(iconOnly[large], large).toBe(builtIn[large]);
    }
  });
});
