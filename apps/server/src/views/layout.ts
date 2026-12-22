// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Page shell: one centred column, the bundled fonts, one stylesheet, at most one
 * page module (type=module with SRI). Page data travels in a non-executing
 * JSON script tag. No images, icon fonts, trackers or cookie banners; the few icons are inline SVG.
 */
import { fitTitle, html, jsonData, raw, type Asset, type SafeHtml, icon } from "@petitions/rendering";
import type { Translator } from "@petitions/core";
import { BRAND, SIGNING_MARK, type BrandColours } from "@petitions/core/brand";
import type { pagePictures, PagePicture, PagePictures } from "../brand-files.ts";
import type { IconTexts } from "./text-icon.ts";
import { tourDialog } from "./tour.ts";

export type { Asset };

export interface LayoutInput {
  t: Translator;
  title: string;
  body: SafeHtml;
  currentUrl?: string;
  script?: Asset | undefined;
  /** Scripts the page loads only when needed (lib/site/page-script.ts), by the id of the template naming each. */
  optionalScripts?: Readonly<Record<string, Asset>>;
  themeScript?: Asset | undefined;
  data?: unknown;
  description?: string;
  sourceUrl?: string;
  /**
   * Set on a petition's pages and on the report form opened for it. Those pages offer their own report action
   * for that petition, so the footer leaves out the general report link.
   */
  ownReport?: boolean;
  /** The operator's colours and name font as a same-origin stylesheet (the CSP refuses inline styles). */
  brandStylesheet?: Asset | undefined;
  /** The operator's images, where the site has them. */
  brand?: PageBrand;
  /** The site's own colours, for the browser chrome (`theme-color`) and the pinned-tab icon. */
  colours?: BrandColours;
  styleIntegrity: string;
  explorePage?: boolean;
  /** The language the deployment's name is written in, so screen readers pronounce it right. */
  brandLocale?: string;
  /** Languages enabled by the operator, in display order. */
  locales?: readonly string[];
  /** The languages in the header's short switch (the footer lists all of `locales`). Defaults to all. */
  menuLocales?: readonly string[];
  /** A local or test deployment: a thin banner under the header says so. */
  demo?: boolean;
  /** Single-column task pages: a short "private by design" panel fills the column beside the content. */
  aside?: boolean;
  /** The welcome tour (views/tour.ts), on the home page and petition pages. */
  tour?: { guest: boolean; firstVisit: boolean };
  /** The page's language's messages that hold the site's small image. */
  iconTexts?: IconTexts | undefined;
  social?: { url: string; image: string; imageAlt?: string; title: string; description: string };
}

/** The hand signing a sheet on the accent tile. Drawn inline so it follows the theme. */
const MARK = raw(
  `<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><rect class="brand-tile" width="32" height="32" rx="7"/><path class="brand-signing" d="${SIGNING_MARK}"/></svg>`,
);

/** The operator's images on a page, each with the dark theme's. */
export interface PageBrand extends Partial<ReturnType<typeof pagePictures>> {
  /** The tab's icon is the operator's: Safari's pinned-tab mask, which is the built-in mark, goes unused. */
  ownIcon?: boolean;
}

/**
 * An image of the operator's; its size attributes give its proportions before it loads. Without a `name` it is
 * decorative, and fetched only once it is shown. One with a still shows that to a reader who asked for less motion.
 */
const brandImage = ({ src, aspect, still }: PagePicture, classes: string, name?: string): SafeHtml => {
  const image = html`<img
    ${still ? "" : html`class="${classes}"`}
    src="${src}"
    alt="${name ?? ""}"
    width="${String(Math.round(100 * aspect))}"
    height="100"
    ${name === undefined ? raw('aria-hidden="true" loading="lazy"') : ""}
  />`;
  return still
    ? html`<picture class="${classes}"
        ><source media="(prefers-reduced-motion: reduce)" srcset="${still}" />
        ${image}</picture
      >`
    : image;
};
/** An image, then the one the dark theme shows in its place (brand-css.ts); nothing where the site has none. */
export const brandImages = (
  [light, dark]: PagePictures = [undefined, undefined],
  classes: string,
  name?: string,
): SafeHtml | "" =>
  light ? html`${brandImage(light, classes, name)}${dark ? brandImage(dark, `${classes} on-dark`, name) : ""}` : "";

/**
 * The site's mark and name, as the header shows them. The operator's logo is decorative beside the name; its name
 * image carries the name as its text. The dark theme shows the images for dark surfaces in their place (brand-css.ts).
 */
export const brandMark = (t: Translator, { logo, nameImage }: PageBrand = {}): SafeHtml => {
  const mark = (image: PagePicture | undefined, classes: string) =>
    image ? html`<img class="${classes}" src="${image.src}" alt="" />` : "";
  return html`${logo?.[0] ? html`${mark(logo[0], "brand-mark")}${mark(logo[1], "brand-mark on-dark")}` : MARK}${
    brandImages(nameImage, "brand-name", t.t("site.name")) || html`<span class="brand-name">${t.t("site.name")}</span>`
  }`;
};
const NAVIGATION = [
  { href: "/", key: "nav.explore" },
  { href: "/ajuda", key: "nav.how" },
] as const;

/** The header's sections below the home page; a path is in one when it is its address or below it. */
const SECTIONS = ["/ajuda", "/criar", "/conta"];

/** The section a path belongs to, so the header can mark where the visitor is. */
function currentSection(path: string): string | undefined {
  if (path === "/") return "/";
  return SECTIONS.find((section) => path === section || path.startsWith(`${section}/`));
}

/**
 * A language the site can show: its short code and name for the switch, its Open Graph form (a language with its
 * region), and the language of the developers page, which is written in Portuguese and English only.
 */
type Language = { code: string; name: string; og: string; documentation: "pt-PT" | "en" };

const LANGUAGES: Readonly<Record<string, Language>> = {
  "pt-PT": { code: "PT", name: "Português", og: "pt_PT", documentation: "pt-PT" },
  mwl: { code: "MR", name: "Mirandés", og: "mwl_PT", documentation: "pt-PT" },
  en: { code: "EN", name: "English", og: "en_GB", documentation: "en" },
  ia: { code: "IA", name: "Interlingua", og: "ia", documentation: "en" },
  isv: { code: "MS", name: "Medžuslovjansky", og: "isv", documentation: "en" },
  tok: { code: "TP", name: "toki pona", og: "tok", documentation: "en" },
};

/** A locale's row; an unlisted one shows its own code and reads the developers page in English. */
export const language = (locale: string): Language =>
  LANGUAGES[locale] ?? { code: locale.toUpperCase(), name: locale, og: locale.replace("-", "_"), documentation: "en" };

export function layout(input: LayoutInput): SafeHtml {
  const { t, colours = BRAND } = input;
  const languageLink = (locale: string) => {
    const url = new URL(input.currentUrl ?? "http://localhost/");
    url.searchParams.set("lang", locale);
    return url.pathname + url.search + url.hash;
  };
  const languages = (input.locales ?? ["pt-PT", "en"]).map((locale) => {
    const { code, name } = language(locale);
    return { locale, code, name, href: languageLink(locale) };
  });
  const path = new URL(input.currentUrl ?? "http://localhost/").pathname;
  // A petition's pages belong to Explore: the link is marked as the current section ("true"), not the page.
  const section = currentSection(path) ?? (input.social ? "/" : undefined);
  const current = (href: string) =>
    section === href ? html` aria-current="${path === href || path.startsWith(`${href}/`) ? "page" : "true"}"` : "";
  const navigation = () =>
    html`${NAVIGATION.map(({ href, key }) => html`<a href="${href}" ${current(href)}>${t.t(key)}</a>`)}<a
        href="/conta"
        class="nav-account"
        id="nav-account"
        data-account="${t.t("nav.account")}"
        ${current("/conta")}
        >${t.t("nav.signIn")}</a
      >`;
  // The header offers the operator's menu languages, and always the one being read, so it is never lost.
  const menu = input.menuLocales ?? input.locales;
  const shortLanguages = html`${languages
    .filter(({ locale }) => !menu || menu.includes(locale) || locale === t.locale)
    .map(
      ({ locale, code, name, href }) =>
        html`<a
          href="${href}"
          hreflang="${locale}"
          lang="${locale}"
          title="${name}"
          aria-label="${name}"
          aria-current="${t.locale === locale ? "true" : "false"}"
          >${code}</a
        >`,
    )}`;
  const hideDemo = () => {
    const url = new URL(input.currentUrl ?? "http://localhost/");
    url.searchParams.set("aviso", "fechar");
    return url.pathname + url.search;
  };
  const languageLinks = html`${languages.map(
    ({ locale, name, href }, index) =>
      html`${index ? html`<span aria-hidden="true"> · </span>` : ""}<a
          href="${href}"
          hreflang="${locale}"
          lang="${locale}"
          aria-current="${t.locale === locale ? "true" : "false"}"
          >${name}</a
        >`,
  )}`;
  const page = html`<!doctype html>
<html lang="${t.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
${input.themeScript ? html`<script src="/static/build/${input.themeScript.file}" integrity="${input.themeScript.integrity}"></script>` : ""}
<title>${input.title} · ${t.t("site.name")}</title>
${input.description ? html`<meta name="description" content="${input.description}" />` : ""}
${
  input.social
    ? html`<link rel="canonical" href="${input.social.url}" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="${t.t("site.name")}" />
        <meta property="og:locale" content="${language(t.locale).og}" />
        ${languages.filter(({ locale }) => locale !== t.locale).map(({ locale }) => html`<meta property="og:locale:alternate" content="${language(locale).og}" />`)}
        <meta property="og:url" content="${input.social.url}" />
        <meta property="og:title" content="${fitTitle(input.social.title, 90, false)}" />
        <meta property="og:description" content="${input.social.description}" />
        <meta property="og:image" content="${input.social.image}" />
        <meta property="og:image:type" content="image/png" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content="${input.social.imageAlt ?? fitTitle(input.social.title, 60)}" />
        ${
          // A petition's card has a square one beside it.
          input.social.image.includes("/preview.png")
            ? html`<meta
                  property="og:image"
                  content="${input.social.image.replace("/preview.png", "/preview-square.png")}"
                />
                <meta property="og:image:type" content="image/png" />
                <meta property="og:image:width" content="1200" />
                <meta property="og:image:height" content="1200" />
                <meta property="og:image:alt" content="${input.social.imageAlt ?? fitTitle(input.social.title, 60)}" />`
            : ""
        }
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:image:alt" content="${input.social.imageAlt ?? fitTitle(input.social.title, 60)}" />`
    : ""
}
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/static/favicon-32.png" sizes="32x32" type="image/png">
<link rel="icon" href="/static/favicon-16.png" sizes="16x16" type="image/png">
${input.brand?.ownIcon ? "" : html`<link rel="mask-icon" href="/static/mask-icon.svg" color="${colours.light.accent}" />`}
<link rel="apple-touch-icon" href="/static/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest?lang=${t.locale}">
<meta name="theme-color" content="${colours.light.accent}" data-light="${colours.light.accent}" data-dark="${colours.dark.page}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${colours.dark.page}">
<link rel="stylesheet" href="/static/style.css?v=${encodeURIComponent(input.styleIntegrity)}" integrity="${input.styleIntegrity}">
${input.brandStylesheet ? html`<link rel="stylesheet" href="/${input.brandStylesheet.file}" integrity="${input.brandStylesheet.integrity}" />` : ""}
${Object.entries(input.optionalScripts ?? {}).map(([id, asset]) => html`<template id="${id}" data-src="/static/build/${asset.file}" data-integrity="${asset.integrity}"></template>`)}
${input.script ? html`<script type="module" src="/static/build/${input.script.file}" integrity="${input.script.integrity}"></script>` : ""}

</head>
<body${input.explorePage ? html` class="page-explore"` : ""}>
<a class="visually-hidden" href="#main">${t.t("site.skip")}</a>
<header class="site-header">
  <div class="frame header-bar">
    <a class="brand" href="/"${input.brandLocale && input.brandLocale !== t.locale ? html` lang="${input.brandLocale}"` : ""}>${brandMark(t, input.brand)}</a>
    <nav class="primary-nav" aria-label="${t.t("site.navigation")}">${navigation()}</nav>
    ${input.explorePage ? "" : html`<a class="header-search" href="/#q">${icon("search")}<span class="header-search-label">${t.t("home.searchButton")}</span></a>`}
    <div class="header-languages" role="group" aria-label="${t.t("site.language")}">${shortLanguages}</div>
    <a class="button nav-create" href="/criar"${current("/criar")}>${icon("plus")}<span class="label-long">${t.t("nav.create")}</span><span class="label-short">${t.t("nav.createShort")}</span></a>
  </div>
</header>
  ${
    input.demo
      ? html`<p class="demo-banner">
          <span class="frame"
            >${t.t("site.demoNotice")} <a class="demo-hide" href="${hideDemo()}">${t.t("site.demoHide")}</a></span
          >
        </p>`
      : ""
  }
<main id="main" class="${input.aside ? "frame has-aside" : "frame"}">
<div class="page-body">
${input.body}
</div>
${input.aside ? privacyAside(t) : ""}
</main>
${input.tour ? tourDialog(t, { ...input.tour, brand: brandMark(t, input.brand), texts: input.iconTexts, languages }) : ""}
${brandImages(input.brand?.footerImage, "footer-strip")}
<footer class="site-footer">
  <div class="frame footer-map">
    <nav class="footer-column footer-take-part" aria-labelledby="footer-petitions">
      <h2 id="footer-petitions">${t.t("footer.col.petitions")}</h2>
      <ul class="footer-links">
        <li><a href="/">${t.t("nav.explore")}</a></li>
        <li><a href="/criar">${t.t("nav.create")}</a></li>
        <li><a href="/conta">${t.t("nav.account")}</a></li>
      </ul>
    </nav>
    <nav class="footer-column" aria-labelledby="footer-help">
      <h2 id="footer-help">${t.t("footer.col.help")}</h2>
      <ul class="footer-links">
        <li><a href="/ajuda">${t.t("nav.how")}</a></li>
        <li><a href="/termos">${t.t("footer.terms")}</a></li>
        ${input.ownReport ? "" : html`<li><a href="/denunciar">${t.t("footer.report")}</a></li>`}
      </ul>
    </nav>
    <nav class="footer-column" aria-labelledby="footer-transparency">
      <h2 id="footer-transparency">${t.t("footer.col.transparency")}</h2>
      <ul class="footer-links">
        <li><a href="/registos">${t.t("footer.logs")}</a></li>
        <li><a href="/programadores">${t.t("footer.developers")}</a></li>
        ${input.sourceUrl ? html`<li><a href="${input.sourceUrl}" rel="noopener noreferrer">${t.t("footer.source")}</a></li>` : ""}
      </ul>
    </nav>
  </div>
  <div class="frame footer-bar">
    <div class="theme-switch" id="theme-switch" role="group" aria-labelledby="theme-switch-title" hidden>
      <span id="theme-switch-title" class="footer-label">${t.t("appearance.title")}</span>
      <span class="segmented">${(["light", "dark", "auto"] as const).map(
        (choice) => html`<button type="button" data-theme-choice="${choice}">${t.t(`appearance.${choice}`)}</button>`,
      )}</span>
    </div>
    <nav class="footer-languages" aria-labelledby="footer-language-title">
      <span id="footer-language-title" class="footer-label">${t.t("site.language")}</span>
      ${languageLinks}
    </nav>
  </div>
</footer>
<nav class="tab-bar" aria-label="${t.t("site.tabBar")}">
  <a href="/"${current("/")}>${icon("grid")}<span>${t.t("tab.explore")}</span></a>
  <a class="tab-create" href="/criar" aria-label="${t.t("tab.create")}"${current("/criar")}>${icon("plusCircle")}<span>${t.t("nav.createShort")}</span></a>
  <a href="/conta" class="nav-account-short"${current("/conta")}>${icon("user")}<span>${t.t("tab.account")}</span></a>
  <a href="/ajuda"${current("/ajuda")}>${icon("help")}<span>${t.t("tab.help")}</span></a>
</nav>
${input.data !== undefined ? jsonData("page-data", input.data) : ""}
</body>
</html>`;
  // Template indentation before a tag is only bytes on the wire: drop it. Text is untouched (author text is
  // escaped, so an indented "<" can only be markup).
  return raw(page.value.replace(/\n[ \t]+</g, "\n<"));
}

/** The short "private by design" panel beside a task; `more` goes at its foot. */
export function privacyAside(t: Translator, more: SafeHtml | "" = ""): SafeHtml {
  return html`<aside class="page-aside" aria-labelledby="page-aside-title">
    <h2 id="page-aside-title">${icon("lock")} ${t.t("aside.title")}</h2>
    <p>${t.t("aside.short")} <a href="/ajuda">${t.t("aside.more")}</a></p>
    ${more}
  </aside>`;
}

/** Live region for status messages, shared by interactive pages. */
export function statusRegion(id = "status"): SafeHtml {
  return html`<div id="${id}" class="notice hidden" role="status" aria-live="polite"></div>`;
}
