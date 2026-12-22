// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The help a passkey error offers, kept in a template on every page that can show one: it costs nothing until
 * an error needs it, and the drawings come from the server. The page script (lib/account/passkey-help.ts) copies
 * it into a fold inside the error, and turns the steps into a stepper like the help page's.
 */
import { html, type SafeHtml } from "@petitions/rendering";
import type { Translator } from "@petitions/core";
import { drawFigures, key, keyedSteps, stepList, type Pencil, type Part } from "./help-steps.ts";

/** A fingerprint: nested ridges, each an arch open at the bottom, around a short core. */
const fingerprint = (p: Pencil, cx: number, cy: number) => [
  p.line([cx, cy - 2], [cx, cy + 6]),
  ...[5, 10, 15].map((r) =>
    p.curve(
      [cx - r, cy + r * 0.7],
      [cx - r, cy - r * 0.3],
      [cx, cy - r - 2],
      [cx + r, cy - r * 0.3],
      [cx + r, cy + r * 0.7],
    ),
  ),
];

/** A browser window with a smaller one in front, and a fingerprint in it. */
const ASKS: (p: Pencil) => Part[] = (p) => [
  ["ink", [p.box(24, 10, 152, 92, 1.5), p.line([24, 24], [176, 24])]],
  ["soft", [p.hatch(25, 25, 150, 76, 9)]],
  ["ink paper", [p.box(58, 38, 84, 56, 1.5)]],
  ["mark", fingerprint(p, 100, 68)],
];

/**
 * The window that asks where to save the passkey: a short list of places, one picked, with the key beside it.
 */
const CHOOSES: (p: Pencil) => Part[] = (p) => [
  ["ink", [p.box(30, 8, 140, 98, 1.5), p.line([30, 22], [170, 22])]],
  ["ink", [36, 60, 84].flatMap((y, row) => [p.loop(48, y, 5), p.line([60, y], [104 - row * 8, y])])],
  ["mark", [p.loop(48, 36, 2), ...key(p, 122, 36)]],
];

/** A laptop showing a code, and a phone held up to it, its camera framing the same code. */
const PHONE: (p: Pencil) => Part[] = (p) => {
  const finder = (x: number, y: number, size = 12) =>
    p.box(x, y, size, size, 1) + p.box(x + size / 3, y + size / 3, size / 3, size / 3, 0);
  const corner = (x: number, y: number, dx: number, dy: number) => p.line([x, y + dy], [x, y], [x + dx, y]);
  return [
    ["ink", [p.box(12, 14, 92, 70, 1.5), p.line([2, 94], [12, 84], [104, 84], [114, 94], [2, 94])]],
    ["mark", [finder(36, 28), finder(66, 28), finder(36, 54), p.box(68, 56, 4, 4, 0), p.box(74, 62, 4, 4, 0)]],
    [
      "ink mv-slide",
      [
        p.box(136, 16, 44, 82, 2),
        p.line([150, 90], [166, 90]),
        corner(142, 26, 7, 7),
        corner(174, 26, -7, 7),
        corner(142, 80, 7, -7),
        corner(174, 80, -7, -7),
      ],
    ],
    ["mark mv-slide", [finder(152, 47)]],
  ];
};

/**
 * The two ways out: the passkey window again, with an arrow coming round to it (try again); and the recovery
 * code, a card with its groups of letters and a key under them (it opens the account without a passkey).
 */
const AGAIN: (p: Pencil) => Part[] = (p) => {
  const group = (x: number, y: number) => p.box(x, y, 8, 10, 0) + p.box(x + 11, y, 8, 10, 0);
  return [
    ["ink", [p.box(12, 34, 64, 50, 1.5)]],
    ["mark", fingerprint(p, 44, 62)],
    ["mark mv-turn", [p.curve([86, 80], [96, 58], [90, 34], [72, 22], [50, 22]), p.line([58, 15], [50, 22], [58, 29])]],
    ["ink", [p.box(116, 22, 74, 70, 1.5), group(124, 32), group(158, 32), group(124, 50), group(158, 50)]],
    ["ink", [p.line([147, 37], [154, 37]), p.line([147, 55], [154, 55])]],
    ["mark", key(p, 132, 78)],
  ];
};

export const PASSKEY_FIGURES = drawFigures({ window: ASKS, choice: CHOOSES, phone: PHONE, retry: AGAIN }, 30);

/** The help links: three topics on the help page, and the recovery code on the account page. */
const LINKS: [href: string, key: string][] = [
  ["/ajuda?sec=assinantes#passkey", "help.passkey"],
  ["/ajuda?sec=assinantes#phone", "help.phone"],
  ["/ajuda?sec=assinantes#devices", "help.devices"],
  ["/conta#recover-account", "recovery.use"],
];

export function passkeyHelp(t: Translator): SafeHtml {
  return html`<template id="passkey-help">
    <summary>${t.t("auth.help")}</summary>
    <p>${t.t("auth.help.intro")}</p>
    ${stepList(t, keyedSteps(t, "auth.help", PASSKEY_FIGURES))}
    <ul class="help-links">
      ${LINKS.map(([href, key]) => html`<li><a href="${href}">${t.t(key)}</a></li>`)}
    </ul>
  </template>`;
}
