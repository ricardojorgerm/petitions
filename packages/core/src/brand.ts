// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The built-in colours of what is drawn outside the stylesheet: icons, share cards, the support badge, the flyer and
 * emails. Each is the stylesheet colour (style.css) of the same name, or a shade of one; a site's own colours replace
 * them (apps/server/src/brand-colours.ts).
 */
export const BRAND = {
  /** The light theme. `accent` colours primary buttons, links, bars and the logo tile. */
  light: {
    accent: "#355e43",
    /** A deeper accent for bands that sit on it (the foot of the share card). */
    strip: "#22402d",
    /** A panel tint for share badges, and the border that keeps them from vanishing on white. */
    badgeBackground: "#f1f4ec",
    badgeEdge: "#c6d1bf",
  },
  /** The dark theme: the same roles, retuned (not inverted) for a dark surface. */
  dark: {
    accent: "#a5bba4",
    accentHover: "#c2d0ba",
    link: "#b8cbb3",
    /** The page behind everything, also the browser chrome colour in dark mode. */
    page: "#242622",
    /** Text on a dark-theme accent button. */
    buttonText: "#1f291e",
    surface: "#2c3129",
    border: "#485141",
  },
} as const;

/** The drawn colours of one site: the built-in ones, or those derived from its settings. */
export type BrandColours = { [Theme in keyof typeof BRAND]: Record<keyof (typeof BRAND)[Theme], string> };

/** The pen's line width on the 32-unit canvas every site icon shares (a little heavier, 2, at favicon sizes). */
export const MARK_STROKE = 1.8;
export const SIGNING_MARK =
  "M15 6H6v20h19v-4 M9 22h1.5l1.5-1.5 1.5 1.5h1 " +
  "M12 19l1-4L24 4l3 3-11 11-4 1z " +
  "M24.5 10l3 2.5a3.5 3.5 0 0 1 .4 5l-4 4.5h-4.5l-3.2-2.7a1.7 1.7 0 0 1 2.2-2.6l1.4 1.1 2-2";
