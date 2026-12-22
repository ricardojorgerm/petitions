// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The site's colours (`site.accentColor`, `site.pageColor`, `site.panelColor`, and `site.textColor` for the light
 * theme's text) and every colour that follows them, in both themes. Each stylesheet colour keeps its lightness and turns by the hue and chroma (OKLCH) between
 * its setting and the stylesheet's own colour for it; in the light theme, surfaces, borders and the accent's shades
 * also follow the setting's lightness, while text and the tints under it keep theirs. Success, warning and error
 * colours stay.
 */
import { readFileSync } from "node:fs";
import { BRAND, type BrandColours } from "@petitions/core/brand";
import type { SiteConfig } from "@petitions/core";

type Setting = "accentColor" | "pageColor" | "panelColor" | "textColor";
type Theme = keyof BrandColours;
type Colours = Readonly<Record<string, string>>;
/** A site's own colours: the stylesheet tokens they change, the colours drawn outside it, and every token. */
export interface SiteColours {
  css: string;
  drawn: BrandColours;
  themes: Record<Theme, Colours>;
}

const stylesheet = readFileSync(new URL("../static/style.css", import.meta.url), "utf8");
/** The `--name: #rrggbb` tokens of the first block under `selector`. */
const tokens = (selector: string): Colours =>
  Object.fromEntries(
    [
      ...stylesheet
        .slice(stylesheet.indexOf(`${selector} {`))
        .split("}")[0]!
        .matchAll(/--([\w-]+): (#[0-9a-f]{6});/g),
    ].map(([, name, value]) => [name!, value!]),
  );
export const STYLESHEET: Record<Theme, Colours> = { light: tokens(":root"), dark: tokens(':root[data-theme="dark"]') };

/** Each setting's colour in the stylesheet (light theme). */
const BASE: Record<Setting, string> = {
  accentColor: "accent",
  pageColor: "page",
  panelColor: "tone",
  textColor: "text",
};
const ACCENT = ["accent", "accent-hover", "accent-soft", "link", "mark", "button-text", "strip"];
/**
 * The setting a colour follows: the rest are panels, borders and text; success, warning and error follow none.
 * With `ownText`, a theme with a text colour of its own, text follows that.
 */
const follows = (name: string, ownText = false): Setting | undefined =>
  /^(ok|warn|error)/.test(name)
    ? undefined
    : ownText && ["text", "muted"].includes(name)
      ? "textColor"
      : ACCENT.includes(name)
        ? "accentColor"
        : ["page", "surface"].includes(name)
          ? "pageColor"
          : "panelColor";
/** Light-theme colours that keep their lightness: text, and the tint text sits on. */
const KEEP_LIGHTNESS = ["text", "muted", "accent-soft", "button-text"];
/** How much more colourful than the stylesheet's a derived colour may become. */
const CHROMA_LIMIT = 1.8;
/** The OKLCH chroma under which a colour reads as white or grey. */
const COLOURLESS = 0.005;

/** Text and what it sits on, in either theme: WCAG AA asks 4.5:1 of each. */
const READING: readonly (readonly [string, string])[] = [
  ["button-text", "accent"],
  ["button-text", "accent-hover"],
  ...["text", "muted", "link"].flatMap((text) =>
    ["page", "surface", "tone", "surface-2", "accent-soft"].map((ground) => [text, ground] as const),
  ),
];

type Lch = [number, number, number];
const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const gamma = (value: number) => (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055);
const channels = (hex: string) => [1, 3, 5].map((at) => linear(parseInt(hex.slice(at, at + 2), 16) / 255)) as Lch;

/** A colour in OKLCH (Björn Ottosson's OKLab, in polar form). */
function oklch(hex: string): Lch {
  const [r, g, b] = channels(hex);
  const [l, m, s] = [
    0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
    0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
    0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
  ].map(Math.cbrt) as Lch;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const z = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(a, z), Math.atan2(z, a)];
}

/** The nearest #rrggbb to an OKLCH colour. */
function hex([lightness, chroma, hue]: Lch): string {
  const [a, z] = [chroma * Math.cos(hue), chroma * Math.sin(hue)];
  const [l, m, s] = [
    lightness + 0.3963377774 * a + 0.2158037573 * z,
    lightness - 0.1055613458 * a - 0.0638541728 * z,
    lightness - 0.0894841775 * a - 1.291485548 * z,
  ].map((value) => value ** 3) as Lch;
  return `#${[
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
    .map((value) =>
      Math.round(Math.min(1, Math.max(0, gamma(value))) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const luminance = ([r, g, b]: readonly number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
const ratio = (x: number, y: number) => Math.max(x, y) / Math.min(x, y);
/** The WCAG contrast ratio of two colours. */
const contrast = (one: string, other: string) => ratio(luminance(channels(one)), luminance(channels(other)));

/** The share of an image's solid pixels (RGBA) that do not stand out from `background`: under 3:1. */
export function faintShare(pixels: Uint8Array, background: string): number {
  const ground = luminance(channels(background));
  let [solid, faint] = [0, 0];
  for (let at = 0; at < pixels.length; at += 4) {
    if (pixels[at + 3]! < 250) continue;
    solid++;
    if (ratio(luminance([0, 1, 2].map((channel) => linear(pixels[at + channel]! / 255))), ground) < 3) faint++;
  }
  return solid ? faint / solid : 0;
}

const COLOUR_SETTINGS = [
  "accentColor",
  "pageColor",
  "panelColor",
  "textColor",
  "footerColor",
  "bandColor",
  "cardTones",
] as const;
/**
 * The site's colour settings as #rrggbb: each name is replaced by its colour in `site.palette`. Throws, naming the
 * setting, for a name the palette does not have.
 */
export function namedColours<Site extends Pick<SiteConfig["site"], (typeof COLOUR_SETTINGS)[number] | "palette">>(
  site: Site,
): Site {
  const resolved = (value: unknown, setting: string): unknown => {
    if (typeof value !== "string")
      return (
        value &&
        Object.fromEntries(Object.entries(value).map(([key, one]) => [key, resolved(one, `${setting}.${key}`)]))
      );
    const colour = value.startsWith("#") ? value : site.palette?.[value];
    if (!colour) throw new Error(`site.${setting}: "${value}" is not in site.palette`);
    return colour;
  };
  return {
    ...site,
    ...Object.fromEntries(COLOUR_SETTINGS.flatMap((one) => (site[one] ? [[one, resolved(site[one], one)]] : []))),
  };
}

/** A tone of share cards and the flyer: a background, the text colour that reads on it and the call to action's. */
export interface CardTone {
  background: string;
  ink: string;
  /** The dark tone: it takes the name's image for dark surfaces. */
  dark: boolean;
  highlight: string;
}
const WHITE = "#ffffff";

/**
 * The tone of the wide card, the square card and the flyer (`site.cardTones`, `site.cardTone`). A tone's text is its
 * own setting, else white or the theme's text colour, whichever reads better on its background; it is a dark tone
 * where white does. Throws, naming the setting, for a tone the site does not have, a background no text reads on
 * (4.5:1) and a highlight that does not read on it (3:1, as large type).
 */
export function cardTones(
  site: Pick<SiteConfig["site"], "cardTones" | "cardTone">,
  { accent, page, text }: Colours,
): Record<"wide" | "square" | "flyer", CardTone> {
  const builtIn: Colours = { dark: accent!, light: page! };
  const tone = (name: string, setting: string): CardTone => {
    const own = site.cardTones?.[name];
    const background = own?.background?.toLowerCase() ?? builtIn[name];
    if (!background)
      throw new Error(
        own
          ? `site.cardTones.${name}.background: a tone other than light and dark needs its background`
          : `${setting}: "${name}" is not a tone of site.cardTones (light and dark are built in)`,
      );
    const dark = contrast(WHITE, background) >= contrast(text!, background);
    const ink = own?.text?.toLowerCase() ?? (dark ? WHITE : text!);
    const highlight = own?.highlight?.toLowerCase() ?? ink;
    for (const [part, colour, least] of [
      // Text that does not read is the text colour's fault where the tone sets one, else the background's.
      [own?.text ? "text" : "background", ink, 4.5],
      ["highlight", highlight, 3],
    ] as const)
      if (own?.[part] && contrast(colour, background) < least)
        throw new Error(
          `site.cardTones.${name}.${part}: ${part === "background" ? "text on it" : `on ${background} it`} is ` +
            `${contrast(colour, background).toFixed(2)}:1, and needs at least ${least}:1: choose a darker or lighter colour`,
        );
    return { background, ink, dark, highlight };
  };
  // Every tone the site sets is checked, drawn or not.
  for (const name of Object.keys(site.cardTones ?? {})) tone(name, "");
  const of = (surface: "wide" | "square" | "flyer") =>
    tone(site.cardTone?.[surface] ?? "dark", `site.cardTone.${surface}`);
  return { wide: of("wide"), square: of("square"), flyer: of("flyer") };
}

/**
 * The rules for the footer's own ground and the band behind the home page's headline (`site.footerColor`,
 * `site.bandColor`). Throws, naming the setting, for a ground its text does not read on (4.5:1).
 */
export function groundsCss(
  site: Pick<SiteConfig["site"], "footerColor" | "bandColor">,
  { text, link }: Colours,
): string {
  const check = (setting: string, ground: string, inks: string[]) => {
    const least = Math.min(...inks.map((ink) => contrast(ink, ground)));
    if (least < 4.5)
      throw new Error(
        `site.${setting}: text on ${ground} is ${least.toFixed(2)}:1, and needs at least 4.5:1: choose a darker or lighter colour`,
      );
  };
  const { footerColor: footer, bandColor: band } = site;
  let css = "";
  if (footer) {
    const ink = contrast(WHITE, footer) >= contrast(text!, footer) ? WHITE : text!;
    check("footerColor", footer, [ink]);
    const mix = (share: number) => `color-mix(in srgb, ${ink} ${share}%, ${footer})`;
    css += `.site-footer { --text: ${ink}; --muted: ${ink}; --link: ${ink}; --accent: ${ink}; --tone: ${footer}; --surface: ${footer}; --surface-2: ${mix(12)}; --accent-soft: ${mix(20)}; --border: ${mix(25)}; --border-card: ${mix(45)}; border-top: 0; color: ${ink}; }\n`;
  }
  if (band) {
    check("bandColor", band, [text!, link!]);
    css += `:root { --band: ${band}; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --band: transparent; } }
:root[data-theme="dark"] { --band: transparent; }
.explore-tools { margin-top: 0; padding-block: var(--space-5); background: var(--band); box-shadow: 0 0 0 100vmax var(--band); clip-path: inset(0 -100vmax); }
`;
  }
  return css;
}

/** The settings the site sets to other than the stylesheet's, in lower case. */
function ownColours(site: Pick<SiteConfig["site"], Setting>): Partial<Record<Setting, string>> {
  return Object.fromEntries(
    (Object.keys(BASE) as Setting[])
      .map((setting) => [setting, site[setting]?.toLowerCase()] as const)
      .filter(([setting, colour]) => colour && colour !== STYLESHEET.light[BASE[setting]]),
  );
}

/** The site's colours, or nothing where it sets the stylesheet's own. Throws, naming the settings, for hard-to-read text. */
export function siteColours(site: Pick<SiteConfig["site"], Setting>): SiteColours | undefined {
  const own = ownColours(site);
  if (Object.keys(own).length === 0) return undefined;
  // The text colour is the light theme's: the dark theme's text stays with the panels.
  const followed = (theme: Theme, name: string) => follows(name, theme === "light" && !!own.textColor);
  const derive = (theme: Theme, name: string, value: string) => {
    const setting = followed(theme, name);
    const chosen = setting && own[setting];
    if (!chosen) return value;
    // The setting's own colour, and the link that repeats the accent, become the setting itself.
    if (theme === "light" && value === STYLESHEET.light[BASE[setting]]) return chosen;
    // A white or grey panel has no tint to give its lines and tracks: they take the accent's, at their own lightness.
    const colourless = setting === "panelColor" && oklch(chosen)[1] < COLOURLESS;
    const seed = colourless ? (own.accentColor ?? STYLESHEET.light.accent!) : chosen;
    const base = STYLESHEET.light[BASE[colourless ? "accentColor" : setting]]!;
    const [[lightness, chroma, hue], [seedLightness, seedChroma, seedHue], [baseLightness, baseChroma, baseHue]] = [
      value,
      seed,
      base,
    ].map(oklch) as [Lch, Lch, Lch];
    const shift =
      theme === "light" && !colourless && !KEEP_LIGHTNESS.includes(name) ? seedLightness - baseLightness : 0;
    return hex([
      lightness + shift,
      chroma * Math.min(CHROMA_LIMIT, seedChroma / baseChroma),
      colourless ? seedHue : hue + seedHue - baseHue,
    ]);
  };
  const themes = { light: {}, dark: {} } as Record<Theme, Record<string, string>>;
  for (const theme of ["light", "dark"] as const)
    for (const [name, value] of Object.entries(STYLESHEET[theme])) themes[theme][name] = derive(theme, name, value);

  const unreadable = (["light", "dark"] as const).flatMap((theme) =>
    READING.flatMap(([text, ground]) => {
      const ratio = contrast(themes[theme][text]!, themes[theme][ground]!);
      if (ratio >= 4.5) return [];
      const settings = [...new Set([followed(theme, text), followed(theme, ground)])].filter(
        (setting) => setting && own[setting],
      );
      return [
        `${settings.map((setting) => `site.${setting}`).join(" and ")}: ${text} on ${ground} in the ${theme} theme is ${ratio.toFixed(2)}:1`,
      ];
    }),
  );
  if (unreadable.length)
    throw new Error(
      `${unreadable.join("; ")}. Text needs a contrast of at least 4.5:1 (WCAG AA): choose a darker or lighter colour`,
    );

  const changed = (theme: Theme) =>
    Object.entries(themes[theme])
      .filter(([name, value]) => value !== STYLESHEET[theme][name])
      .map(([name, value]) => ` --${name}: ${value};`)
      .join("");
  const drawn = (theme: Theme) =>
    Object.fromEntries(
      Object.entries(BRAND[theme]).map(([key, value]) => {
        const name = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
        return [key, themes[theme][name] ?? derive(theme, name, value)];
      }),
    );
  return {
    css:
      `:root {${changed("light")} }\n` +
      `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {${changed("dark")} } }\n` +
      `:root[data-theme="dark"] {${changed("dark")} }\n`,
    drawn: { light: drawn("light"), dark: drawn("dark") } as BrandColours,
    themes,
  };
}
