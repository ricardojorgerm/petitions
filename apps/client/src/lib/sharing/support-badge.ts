// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import {
  nameFontFamily,
  brandImagesOn,
  textFontFamily,
  withoutEmoji,
  wrapWords,
  type BrandPicture,
  type SiteBrand,
} from "@petitions/rendering";
/** A voluntary personal statement, composed locally; never reads signer or receipt data. */
import { BRAND, MARK_STROKE, SIGNING_MARK } from "@petitions/core/brand";
import type { Translator } from "@petitions/core/i18n";
import { byId, downloadBlob, element, status, wasCancelled } from "../site/dom.ts";
import { loadBrandFonts } from "../../views/brand-font.ts";

/**
 * Wraps into at most `max` lines, then narrows the measure while the line count holds, so lines even out.
 * `truncated` says whether the text had to be cut with "…" to fit: a text that itself ends in "…" is not.
 */
function wrap(
  context: CanvasRenderingContext2D,
  value: string,
  width: number,
  max: number,
): { lines: string[]; truncated: boolean } {
  const greedy = (limit: number) => wrapWords(value, (text) => context.measureText(text).width <= limit);
  const first = greedy(width);
  if (first.length > max) {
    const visible = first.slice(0, max);
    let last = visible[max - 1] ?? "";
    while (context.measureText(`${last}…`).width > width)
      last = last.slice(0, last.lastIndexOf(" ") > 0 ? last.lastIndexOf(" ") : -1);
    visible[max - 1] = `${last.replace(/[\s,.;:–-]+$/, "")}…`;
    return { lines: visible, truncated: true };
  }
  let best = first;
  for (let limit = width - 8; limit > width / 2; limit -= 8) {
    const attempt = greedy(limit);
    // Stop when the lines multiply or when a narrower measure would cut a word in two.
    if (attempt.length !== first.length || attempt.join(" ") !== first.join(" ")) break;
    best = attempt;
  }
  return { lines: best, truncated: false };
}

/** The side of a QR tile that fits in `room`: whole-pixel modules (no seams) and a four-module clear margin. */
export const qrTileSide = (count: number, room: number): number => Math.floor(room / (count + 8)) * (count + 8);

/**
 * A QR code (its modules, dark as true) on a white tile of `side` from `qrTileSide`, its corners rounded by `radius`.
 */
export function drawQrTile(
  context: CanvasRenderingContext2D,
  modules: readonly (readonly boolean[])[],
  x: number,
  y: number,
  side: number,
  radius = 0,
): void {
  const cell = side / (modules.length + 8);
  context.fillStyle = "#ffffff";
  context.beginPath();
  context.roundRect(x, y, side, side, radius);
  context.fill();
  context.fillStyle = "#111111";
  modules.forEach((row, r) =>
    row.forEach((dark, c) => {
      if (dark) context.fillRect(x + (c + 4) * cell, y + (r + 4) * cell, cell, cell);
    }),
  );
}

/**
 * The title at the largest size (from `maxFontSize` down to `minFontSize`, in steps of 2) at which it fits `maxLines` lines
 * whole. At the smallest size it may take `extraLines` more; only a title that still does not fit is cut with "…".
 */
export function fitTitle(
  context: CanvasRenderingContext2D,
  text: string,
  width: number,
  maxLines: number,
  maxFontSize: number,
  minFontSize: number,
  fontFor: (size: number) => string,
  extraLines = 2,
): { size: number; lines: string[] } {
  for (let size = maxFontSize; size >= minFontSize; size -= 2) {
    context.font = fontFor(size);
    const { lines, truncated } = wrap(context, text, width, maxLines);
    if (!truncated) return { size, lines };
  }
  context.font = fontFor(minFontSize);
  return { size: minFontSize, lines: wrap(context, text, width, maxLines + extraLines).lines };
}

/**
 * The address at full size, never squeezed: the largest size that fits one line; else two lines, broken at a
 * slash, at the smallest size.
 */
export function fitAddress(
  context: CanvasRenderingContext2D,
  text: string,
  width: number,
  maxFontSize: number,
  minFontSize: number,
  fontFor: (size: number) => string,
): { size: number; lines: string[] } {
  for (let size = maxFontSize; size >= minFontSize; size -= 2) {
    context.font = fontFor(size);
    if (context.measureText(text).width <= width) return { size, lines: [text] };
  }
  context.font = fontFor(minFontSize);
  let split = text.lastIndexOf("/");
  while (split > 0 && context.measureText(text.slice(0, split)).width > width) split = text.lastIndexOf("/", split - 1);
  return split > 0
    ? { size: minFontSize, lines: [text.slice(0, split), text.slice(split)] }
    : { size: minFontSize, lines: [text] };
}

export interface BadgeFacts {
  siteName: string;
  brand: SiteBrand;
  /** The petition's QR code (for the story's sticker). */
  modules?: boolean[][];
}

/** Binds the badge tool in `section`, whose preview is drawn while the section is open. */
export function bindSupportBadge(
  section: HTMLDetailsElement,
  t: Translator,
  title: string,
  url: string,
  facts: BadgeFacts,
): void {
  const reason = byId<HTMLTextAreaElement>("badge-reason");
  const palette = byId<HTMLSelectElement>("badge-palette");
  const shape = byId<HTMLSelectElement>("badge-shape");
  const preview = byId("badge-preview");
  const save = byId<HTMLButtonElement>("badge-save");
  const send = byId<HTMLButtonElement>("badge-send");
  const failed = () => status(t.t("share.assetError"), "error");
  let blob: Blob | undefined;
  let imageUrl: string | undefined;
  let version = 0;
  const name = `${new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "petition"}-support.png`;
  const address = url.replace(/^https?:\/\//, "");
  const file = () => blob && new File([blob], name, { type: "image/png" });
  const render = async () => {
    const current = ++version;
    blob = undefined;
    save.disabled = send.disabled = true;
    await loadBrandFonts(facts.brand);
    const story = shape.value === "story";
    // The story is 1080×1920; its words are a fifth larger than the card's, leaving the lower third to the QR.
    const layoutScale = story ? 1.2 : 1;
    const canvas = document.createElement("canvas");
    canvas.width = story ? 1080 : 1000;
    const context = canvas.getContext("2d");
    if (!context) return failed();
    const family = textFontFamily(facts.brand);
    const font = (size: number) => `${size}px ${family}`;
    const heavy = (size: number) => `bold ${size}px ${family}`;
    const left = story ? 96 : 100;
    // The card keeps its right side for the QR code; the story puts it under the text.
    const qrSide = !story && facts.modules ? 300 : 0;
    const inner = canvas.width - 2 * left - (qrSide ? qrSide + 40 : 0);
    const reasonSize = Math.round(42 * layoutScale);
    // The title takes the largest size at which it fits in full (down to 40px) in four lines; at 40px the card
    // allows two more.
    const { size: titleSize, lines: titles } = fitTitle(
      context,
      withoutEmoji(title),
      inner,
      4,
      Math.round(64 * layoutScale),
      Math.round(40 * layoutScale),
      heavy,
      // A story has a fixed height to fill: its title stays within four lines.
      story ? 0 : 2,
    );
    context.font = font(reasonSize);
    const reasons = wrap(context, withoutEmoji(reason.value.slice(0, 120)), inner, story ? 2 : 5).lines;
    const titleStep = Math.round(titleSize * 1.15);
    const reasonStep = Math.round(reasonSize * 1.3);
    // Heights of each block, top to bottom.
    const brand = 56 * layoutScale + 40 * layoutScale;
    const signed = 72 * layoutScale + 32 * layoutScale;
    const titleBlock = titles.length * titleStep;
    const reasonBlock = reasons.length ? 28 * layoutScale + reasons.length * reasonStep : 0;
    // The address takes the card's whole width (under the QR code), at a size it fits in full.
    const wide = canvas.width - 2 * left;
    const addressFit = fitAddress(
      context,
      address,
      wide,
      Math.round(38 * layoutScale),
      Math.round(26 * layoutScale),
      font,
    );
    const addressStep = Math.round(addressFit.size * 1.3);
    const foot = 56 * layoutScale + 50 * layoutScale + (addressFit.lines.length - 1) * addressStep;
    // On the card the footer starts below the QR code.
    const qrBottom = qrSide ? 96 + brand + qrSide + 48 : 0;
    // A story keeps clear of the top 250px and the bottom 340px (the app's own controls); its QR code is a 460px white
    // tile centred in the lower third (1120 to 1580), and the words take the optical centre of the space above it.
    const start = story ? 250 : 96;
    const sticker = story && facts.modules ? 460 : 0;
    const withSticker = sticker > 0;
    const limit = story ? (withSticker ? 1090 : 1580) : Infinity;
    const content = start + brand + signed + titleBlock + reasonBlock + 48 * layoutScale + foot + (story ? 0 : 72);
    canvas.height = story
      ? 1920
      : Math.max(Math.round(content), qrSide + 260, qrBottom ? Math.round(qrBottom + foot + 72) : 0);
    const { light, dark } = facts.brand.colours ?? BRAND;
    const colours =
      palette.value === "dark"
        ? [dark.surface, "#ffffff", dark.accentHover, dark.border]
        : palette.value === "green"
          ? [light.accent, "#ffffff", "#ffffff", light.strip]
          : [light.badgeBackground, "#1b2227", light.accent, light.badgeEdge];
    const [background = "#fff", foreground = "#1b2227", accent = light.accent, edge = light.badgeEdge] = colours;
    // A story fills the whole portrait screen; the badge keeps a transparent margin (to sit over a photo)
    // and a border, so the light one does not vanish on a white page.
    context.fillStyle = background;
    if (story) context.fillRect(0, 0, canvas.width, canvas.height);
    else {
      context.beginPath();
      context.roundRect(32, 32, canvas.width - 64, canvas.height - 64, 64);
      context.fill();
      context.strokeStyle = edge;
      context.lineWidth = 4;
      context.stroke();
    }
    // In a story the blocks spread over the height; otherwise they follow each other.
    const gaps = 4;
    const spare = story ? Math.max(0, (limit - content) / (gaps + 1)) : 0;
    let y = start + spare;
    // The site's mark and name.
    const mark = 56 * layoutScale;
    const { logo, nameImage } = brandImagesOn(facts.brand, foreground === "#ffffff");
    const markWidth = mark * (logo?.aspect ?? 1);
    const nameLeft = left + markWidth + 20 * layoutScale;
    /** One of the operator's images, as tall as the mark. */
    const picture = async ({ src, aspect }: BrandPicture, x: number) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      context.drawImage(image, x, y, mark * aspect, mark);
    };
    if (logo) await picture(logo, left);
    else {
      context.fillStyle = accent;
      context.beginPath();
      context.roundRect(left, y, mark, mark, (mark * 7) / 32);
      context.fill();
      context.save();
      context.translate(left, y);
      context.scale(mark / 32, mark / 32);
      context.strokeStyle = background;
      context.lineWidth = MARK_STROKE;
      context.lineCap = context.lineJoin = "round";
      context.stroke(new Path2D(SIGNING_MARK));
      context.restore();
    }
    if (nameImage) await picture(nameImage, nameLeft);
    else {
      context.fillStyle = foreground;
      context.font = `bold ${Math.round(40 * layoutScale)}px ${nameFontFamily(facts.brand)}`;
      context.fillText(facts.siteName, nameLeft, y + mark * 0.72, inner - markWidth);
    }
    y += brand + spare;
    context.fillStyle = accent;
    context.font = heavy(Math.round(72 * layoutScale));
    context.fillText(t.t("share.badgeSigned"), left, y + 72 * layoutScale * 0.8, inner);
    y += signed;
    context.fillStyle = foreground;
    context.font = heavy(titleSize);
    titles.forEach((line, index) => context.fillText(line, left, y + titleSize * 0.85 + index * titleStep));
    y += titleBlock;
    if (reasons.length) {
      y += 28 * layoutScale;
      context.font = font(reasonSize);
      reasons.forEach((line, index) => context.fillText(line, left, y + reasonSize * 0.9 + index * reasonStep));
      y += reasons.length * reasonStep;
    }
    y += 48 * layoutScale + spare;
    if (qrBottom) y = Math.max(y, qrBottom);
    // An invitation and where to sign, without the scheme: short enough to read and type from a photo.
    context.fillStyle = accent;
    context.font = heavy(Math.round(44 * layoutScale));
    context.fillText(t.t("share.badgeInvite"), left, y + 40 * layoutScale, wide);
    context.fillStyle = foreground;
    context.font = font(addressFit.size);
    addressFit.lines.forEach((line, index) =>
      context.fillText(line, left, y + 40 * layoutScale + 50 * layoutScale + index * addressStep),
    );
    y += foot + spare;
    // The story's sticker: the QR code on white, so a viewer can point a second phone at it.
    if (withSticker && facts.modules) {
      // The tile centred across the story.
      const side = qrTileSide(facts.modules.length, sticker);
      drawQrTile(context, facts.modules, Math.round((canvas.width - side) / 2), 1120, side, 36);
    }
    // The card's QR code, on white, beside the text.
    if (qrSide && facts.modules) {
      const side = qrTileSide(facts.modules.length, qrSide);
      drawQrTile(context, facts.modules, canvas.width - left - side, Math.round(96 + brand), side, 20);
    }
    const next = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (current !== version) return;
    if (!next) return failed();
    blob = next;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = URL.createObjectURL(next);
    preview.replaceChildren(
      element("img", {
        src: imageUrl,
        alt: `${t.t("share.badgeSigned")}: ${title}${reason.value.trim() ? ` — ${reason.value.trim()}` : ""} · ${address}`,
      }),
    );
    save.disabled = !reason.value.trim();
    send.disabled = save.disabled;
    const artifact = file();
    send.hidden = !(artifact && navigator.canShare?.({ files: [artifact] }));
  };
  save.addEventListener("click", () => {
    if (blob && reason.value.trim()) downloadBlob(blob, name);
  });
  send.addEventListener("click", async () => {
    const artifact = file();
    if (!artifact || !reason.value.trim()) return;
    try {
      await navigator.share({ files: [artifact] });
    } catch (error) {
      if (!wasCancelled(error)) failed();
    }
  });
  const draw = () => {
    if (section.open) void render();
  };
  reason.addEventListener("input", draw);
  palette.addEventListener("change", draw);
  shape.addEventListener("change", draw);
  section.addEventListener("toggle", draw);
  draw();
}
