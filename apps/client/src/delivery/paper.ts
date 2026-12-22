// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The paper a delivery list is drawn on: A4 at about 200 DPI, upright or turned, and its 16 colours. */
export const PAGE_WIDTH = 1654;
export const PAGE_HEIGHT = 2339;
export const PAPER_WHITE = "#ffffff";
export const PAPER_INK = "#1b1f24";
export const PAPER_ACCENT = "#355e43";
export const PAPER_MUTED = "#4f5761";
export const PAPER_SOFT_ACCENT = "#e6ecdf";
export const PAPER_ZEBRA = "#f6f8fa";
export const PAPER_RULE = "#d0d7de";

/** The PDF format fixes both the palette's colours and their order. */
export const PAPER_PALETTE: readonly string[] = [
  PAPER_WHITE,
  PAPER_ZEBRA,
  PAPER_RULE,
  PAPER_SOFT_ACCENT,
  PAPER_MUTED,
  PAPER_INK,
  "#363a3e",
  "#6f7275",
  "#8d8f92",
  "#adaeb0",
  "#cdcecf",
  "#e8e9e9",
  PAPER_ACCENT,
  "#688672",
  "#9aafa1",
  "#c6d2ca",
];

/** Page size: portrait, or landscape for a form whose columns do not fit side by side in portrait. */
export interface PageSize {
  width: number;
  height: number;
}

export const PORTRAIT: PageSize = { width: PAGE_WIDTH, height: PAGE_HEIGHT };
export const LANDSCAPE: PageSize = { width: PAGE_HEIGHT, height: PAGE_WIDTH };
