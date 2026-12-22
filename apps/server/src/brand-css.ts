// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The stylesheet of the operator's brand: its colours, its typefaces and the rules of the images it sets. */
import type { SiteConfig } from "@petitions/core";
import type { SiteBrand } from "@petitions/rendering";
import type { BrandFiles, PagePictures } from "./brand-files.ts";

const face = (family: string, src: string, weight: number) =>
  `@font-face { font-family: "${family}"; src: url("${src}") format("truetype"); font-weight: ${weight}; font-display: swap; }\n`;

const DARK = ':root[data-theme="dark"]';
const DEVICE_DARK = ':root:not([data-theme="light"])';
/** The name's image is as tall as the mark, which then sits level with it. */
const NAME_IMAGE = `.brand img.brand-name { inset-block-start: 0; width: auto; height: var(--brand-mark-size); }
.brand:has(img.brand-name) .brand-mark { inset-block-start: 0; }
`;
/** An image for dark surfaces follows the one it stands in for; each theme hides the other's. */
const ON_DARK = `:root[data-theme="light"] .on-dark, ${DARK} :has(+ .on-dark) { display: none !important; }
@media (prefers-color-scheme: dark) {
  ${DEVICE_DARK} :has(+ .on-dark) { display: none !important; }
}
@media not (prefers-color-scheme: dark) {
  :root:not([data-theme="dark"]) .on-dark { display: none !important; }
}
`;
/** Shown in the drawn tick's place once the signing flow is at "received". */
const RECEIVED_IMAGE = `.received-image { display: none; }
.received-image img { display: block; width: 65%; max-width: 16rem; height: auto; margin: 0 auto var(--space-4); }
.signing-flow[data-phase="received"] .received-image { display: block; }
.signing-flow:has(.received-image) .completion-check { display: none; }
`;
const FOOTER_IMAGE = `.footer-strip { display: block; flex: none; width: 100%; height: auto; }\n`;
/** The writing tip heads the editor's side column in the first step; phones have no room for it. */
const TIP_IMAGE = `.tip-image { width: auto; max-width: 100%; height: 5rem; margin-bottom: var(--space-3); object-fit: contain; }
.tour-link h2 { margin: 0 0 var(--space-3); }
.writing-tip { display: none; }
@media (min-width: 56rem) {
  #editor[data-current-step="1"]:not(.hidden) ~ .editor-tools > .writing-tip { display: block; margin-bottom: var(--space-6); }
}
`;

/** The small image in a line of text: taller than the letters without parting the lines, and never alone on one. */
const TEXT_ICON = `.with-icon { white-space: nowrap; }
.text-icon { width: auto; height: 1.4em; margin-block: -0.2em; margin-inline-end: 0.15em; vertical-align: -0.32em; }
`;

/** One radius for what the stylesheet rounds by `--radius`, and for the panels, cards and notices it leaves square. */
const corners = (radius: number) => `:root { --radius: ${radius}px; }
.notice, .card, .page-aside, .editor-tools, .tour, #author-thanks, .petition-info, .withdraw-line, .signing-consent, .sealing-example, .sealing-example-value, .error-help { border-radius: var(--radius); }
@media (min-width: 48rem) { .petition-featured { border-radius: var(--radius); } }
`;
/** The mark beside the name, `scale` times the name's height. */
const logoScale = (scale: number) =>
  `.brand .brand-mark { width: calc(var(--brand-mark-size) * ${scale}); height: calc(var(--brand-mark-size) * ${scale}); }
.brand img.brand-mark { width: auto; }
`;
/** Page headings, a petition's title wherever it leads, the home page's promise and the message of a received signature. */
const headings = (declarations: string) =>
  `h1, h2, h3, .petition-card h3, .petition-featured h3, .signing-layout h1, .explore-tagline, #done-message { ${declarations}}
`;
/** A flow's steps as one line: the current step alone is on screen, the list stays whole for screen readers. */
const COMPACT_STEPS = `.steps.compact, .signing-flow .steps.compact { position: static; display: block; width: auto; height: auto; margin: var(--space-3) 0; overflow: visible; clip-path: none; white-space: normal; }
.steps.compact li, .steps.compact li[aria-current] .step-of { position: static; width: auto; height: auto; padding: 0; border: 0; clip: auto; clip-path: none; overflow: visible; white-space: normal; color: var(--link); font-size: var(--text-sm); font-weight: 700; }
.steps.compact li:not([aria-current]), .steps.compact .step-number { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.signing-flow:is([data-phase="received"], [data-phase="notice"]) .steps.compact { display: none; }
#editor > .back-link { float: inline-start; margin: 0 var(--space-4) 0 0; }
#editor > .steps.compact { max-width: none; margin: 0; line-height: var(--control); text-align: end; }
`;

const SOLID_CREATE = `.site-header .nav-create, .site-header .nav-create[aria-current="page"] { background: var(--accent); color: var(--button-text); }
.site-header .nav-create:hover { background: var(--accent-hover); color: var(--button-text); }
`;

/** Groups straight on the page: no box, a line beside a side column, and a soft accent ground for what must stand out. */
const OPEN_PANELS = `.card, .page-aside, .petition-info, .withdraw-line, .petition-featured, .empty-state, .editor-tools, .wait-card, .account-choices > *, .results .review-item, .signing-layout > :is(.signing-flow, .page-aside) { padding-inline: 0; border-radius: 0; background: transparent; }
.signing-layout { --panel-padding: 0; }
.card + .card, .withdraw-line, .results .review-item { border-top: 1px solid var(--border); }
.withdraw-line { text-align: start; }
.notice, .goal-example, .sealing-example { background: var(--accent-soft); }
.sealing-example { margin: var(--space-4) 0 0; padding: var(--space-4); }
.signing-consent { padding: 0; background: transparent; }
.live-preview-head { background: transparent; }
fieldset.card { border-width: 1px 0 0; }
#editor > .card { clear: both; margin-top: 0; padding-top: 0; }
.account-choices { gap: var(--space-5) var(--space-7); }
.account-choices > .primary-choice { border-top: 0; background: transparent; }
@media (max-width: 55.999rem) { .editor-tools { padding-inline: var(--gutter); background: var(--page); } }
@media (min-width: 48rem) { .petition-featured { margin-top: 0; border-radius: 0; border-bottom: 1px solid var(--rule-strong); } }
@media (min-width: 56rem) {
  .petition > .petition-sidebar, .signing-layout > .page-aside, #editor-workspace > .editor-tools { padding-inline-start: var(--space-6); border-inline-start: 1px solid var(--rule-strong); }
}
@media (min-width: 60rem) { .has-aside > .page-aside { padding-inline-start: var(--space-6); border-inline-start: 1px solid var(--rule-strong); } }
`;

/**
 * The home page's petitions with the leading one beside the next three, in lines the height of the taller side, and
 * the rest (every one, in a search or another order) as rows: the count, the petition, when it closes.
 */
const FEATURED_LAYOUT = `.petition-card { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-3); padding: var(--space-5) 0; }
.petition-card :is(.card-main, .card-support) { display: contents; }
.petition-card :is(h3, .result-summary, .card-kicker, .meter-wrap) { flex: 0 0 100%; }
.petition-card h3 { font-weight: 700; }
.petition-card :is(.card-when, .card-count, .card-recent) { flex: none; margin: 0; order: 2; }
.petition-card .card-count { order: 1; }
.petition-card .card-count strong { margin: 0; font-size: inherit; font-weight: 700; }
.petition-card .meter { height: 0.4375rem; border-radius: 999px; background: var(--track); }
.petition-card:not(.petition-featured) :is(.card-sign, .result-summary, .meter-wrap) { display: none; }
.card-kicker { margin: 0; color: var(--link); font-weight: 600; }
.petition-featured { padding: var(--space-5) 0 var(--space-6); }
.petition-featured .meter-wrap { margin: var(--space-3) 0 var(--space-1); }
.petition-featured .card-count { font-size: var(--text-md); }
.petition-featured .card-count strong { display: inline; line-height: inherit; letter-spacing: 0; }
.petition-featured .card-sign { order: 3; margin-top: var(--space-3); margin-inline-end: 50%; }
@media (min-width: 48rem) {
  .petition-card:not(.petition-featured) { display: grid; grid-template-columns: 7rem minmax(0, 1fr) auto; column-gap: var(--space-6); align-items: center; }
  .petition-card:not(.petition-featured) .card-support { display: grid; grid-area: 1 / 1 / span 2; grid-template-columns: 100%; gap: var(--space-2); }
  .petition-card:not(.petition-featured) :is(h3, .result-summary) { display: block; grid-column: 2; }
  .petition-card:not(.petition-featured) .card-when { grid-area: 1 / 3 / span 2; }
  .petition-card:not(.petition-featured) .card-count strong { font-size: var(--text-xl); line-height: 1.1; }
  .petition-card:not(.petition-featured) .card-count span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .petition-card:not(.petition-featured) .meter-wrap { display: block; order: 2; }
  .with-featured { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: var(--space-5); }
  .with-featured > * { grid-column: 1 / -1; }
  .with-featured > .petition-featured { grid-area: 1 / 1 / span 3 / 2; align-content: start; margin: 0; padding: 0 var(--space-7) var(--space-5) 0; border: 0; background: none; }
  .with-featured > .petition-featured ~ :nth-child(-n + 4) { display: flex; grid-column: 2; align-content: start; align-items: baseline; column-gap: var(--space-3); padding: 0 0 var(--space-5) var(--space-6); border: 0; border-inline-start: 1px solid var(--rule-strong); }
  .with-featured > .petition-featured ~ :nth-child(-n + 4) .card-support { display: contents; }
  .with-featured > .petition-featured ~ :nth-child(-n + 4) :is(.result-summary, .meter-wrap) { display: none; }
  .with-featured > .petition-featured ~ :nth-child(-n + 4) .card-count strong { font-size: inherit; }
  .with-featured > .petition-featured ~ :nth-child(-n + 4) .card-count span { position: static; clip-path: none; }
  .with-featured > .petition-featured ~ :nth-child(n + 3):nth-child(-n + 4)::before { content: ""; flex: 0 0 100%; margin-bottom: var(--space-4); border-top: 1px solid var(--border); }
  .with-featured > :nth-child(5) { border-top: 1px solid var(--rule-strong); }
}
`;

/** One image behind the words, twice: beside the home page's search, where there is a margin for it, and over the footer. */
const sky = ([light, dark]: PagePictures) => `:root { --sky: url("${light!.src}"); }
@media (prefers-color-scheme: dark) { ${DEVICE_DARK} { --sky: url("${(dark ?? light)!.src}"); } }
${DARK} { --sky: url("${(dark ?? light)!.src}"); }
main, .explore-tools { position: relative; isolation: isolate; }
main::after, .explore-tools::after { content: ""; position: absolute; z-index: -1; aspect-ratio: ${light!.aspect}; background: var(--sky) center / contain no-repeat; }
main::after { inset: auto calc(50% - 43vw) var(--space-1) auto; width: clamp(3.5rem, 9vw, 7.5rem); }
.explore-tools::after { inset: var(--space-2) calc(-1 * var(--space-5)) auto auto; width: 4.5rem; }
@media (min-width: 48rem) { .explore-tools::after { display: none; } }
@media (min-width: 80rem) { .explore-tools::after { display: block; inset: 1.5rem -8rem auto auto; width: 7rem; } }
`;

/** `brand` has the addresses the fonts are served at. Empty when the site sets nothing of its own. */
export const brandCss = (
  files: BrandFiles,
  { nameFont, textFont }: SiteBrand,
  {
    stepStyle,
    createButton,
    panels,
    exploreLayout,
  }: Partial<Pick<SiteConfig["site"], "stepStyle" | "createButton" | "panels" | "exploreLayout">> = {},
  skyImage?: PagePictures,
): string =>
  [
    files.colours?.css ?? "",
    files.grounds ?? "",
    files.cornerRadius === undefined ? "" : corners(files.cornerRadius),
    files.logoScale === undefined ? "" : logoScale(files.logoScale),
    files.textFont?.headings ? headings(files.textFont.headings) : "",
    stepStyle === "compact" ? COMPACT_STEPS : "",
    createButton === "solid" ? SOLID_CREATE : "",
    panels === "open" ? OPEN_PANELS : "",
    exploreLayout === "featured" ? FEATURED_LAYOUT : "",
    nameFont
      ? `${face(nameFont.family, nameFont.src, 700)}:root { --serif: "${nameFont.family}", Georgia, serif; }\n`
      : "",
    textFont
      ? `${face(textFont.family, textFont.regular, 400)}${face(textFont.family, textFont.bold, 700)}` +
        `html { font-family: "${textFont.family}", system-ui, sans-serif; }\n`
      : "",
    files.nameImage ? NAME_IMAGE : "",
    Object.keys(files).some((one) => one.endsWith("Dark")) ? ON_DARK : "",
    files.receivedImage ? RECEIVED_IMAGE : "",
    files.footerImage ? FOOTER_IMAGE : "",
    files.tipImage ? TIP_IMAGE : "",
    files.icon ? TEXT_ICON : "",
    skyImage?.[0] ? sky(skyImage) : "",
  ].join("");
