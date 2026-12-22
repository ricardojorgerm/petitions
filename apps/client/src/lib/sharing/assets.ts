// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Sharing stays on the device: canonical links, local assets, no referral identifiers. */
import qrcode from "qrcode-generator";
import type { Translator } from "@petitions/core/i18n";
import { byId, downloadBlob, element, shareOrElse, show, status } from "../site/dom.ts";
import { loadedPageData } from "../site/page.ts";
import { copyByHand, copyField } from "./sharing.ts";
import { bindSupportBadge, drawQrTile, qrTileSide } from "./support-badge.ts";
import { dataUrl, embeddedBrandFontCss } from "../../views/brand-font.ts";
import type { FlyerSpec } from "../../views/flyer-pdf.ts";
import type { FlyerOperations } from "../../workers/share-pdf-worker.ts";
import { operationWorker } from "../../workers/messaging.ts";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  shareMessage,
  socialCardSvg,
  type SiteBrand,
  type SocialCardInput,
} from "@petitions/rendering";

export function qrCode(url: string): ReturnType<typeof qrcode> {
  const qr = qrcode(0, "Q");
  qr.addData(url);
  qr.make();
  return qr;
}
/** The QR code's modules, row by row, dark as true: the flyer draws its own as vector paths. */
function qrModules(url: string): boolean[][] {
  const qr = qrCode(url);
  return Array.from({ length: qr.getModuleCount() }, (_, row) =>
    Array.from({ length: qr.getModuleCount() }, (_, col) => qr.isDark(row, col)),
  );
}

/** Downloads are named after the petition's public address, e.g. `mais-arvores-qr.png`. */
function petitionAssetFilename(url: string, suffix: string): string {
  const slug = new URL(url).pathname.split("/").filter(Boolean).at(-1);
  return `${slug ?? "petition"}-${suffix}`;
}
/** Draws on a fresh canvas and hands back a PNG, or undefined when the browser cannot. */
function drawPng(
  width: number,
  height: number,
  draw: (context: CanvasRenderingContext2D) => void,
): Promise<Blob | undefined> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return Promise.resolve(undefined);
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  draw(context);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? undefined), "image/png"));
}
/**
 * The A5 flyer, drawn as vector PDF by a worker loaded only now and ended once it answers or fails; no petition
 * data leaves the device. Any failure shows the same notice.
 */
export async function flyerPdf(spec: FlyerSpec): Promise<Blob> {
  const worker = operationWorker<FlyerOperations>(() => loadedPageData()?.sharePdf, "flyer");
  try {
    const bytes = await worker.call({ type: "flyer", spec });
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
  } finally {
    worker.stop();
  }
}

/** The card's content: the page's own (with the count) when it has it, else the title and the address. */
function cardData(t: Pick<Translator, "t">, title: string, url: string): SocialCardInput {
  const { host, pathname: path } = new URL(url);
  return (
    loadedPageData()?.card ?? {
      title,
      siteName: document.querySelector(".site-header .brand")?.textContent?.trim() ?? host,
      host,
      path,
      text: { count: "", remaining: "", by: "", cta: t.t("card.cta"), urgency: "" },
    }
  );
}
/** The operator's logo and name font, where the site has them. */
const siteBrand = (): SiteBrand => loadedPageData()?.brand ?? {};
/** Renders the card's SVG to a PNG through an image (a blob address, which the CSP allows). */
async function cardPng(input: SocialCardInput): Promise<Blob | undefined> {
  // An SVG drawn as an image cannot fetch, so the fonts and the operator's images travel inside it.
  const brand = siteBrand();
  const font = await embeddedBrandFontCss(brand);
  let svg = socialCardSvg(input, "wide", brand).replace(
    /<svg([^>]*)>/,
    `<svg$1>${font ? `<style>${font}</style>` : ""}`,
  );
  for (const [address, src] of [...svg.matchAll(/ href="([^"]+)"/g)])
    svg = svg.replace(address, ` href="${await dataUrl(src!, "image/png").catch(() => "")}"`);
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      void Promise.resolve()
        .then(() => drawPng(CARD_WIDTH, CARD_HEIGHT, (context) => context.drawImage(image, 0, 0)))
        .then(resolve, () => resolve(undefined))
        .finally(() => URL.revokeObjectURL(url));
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(undefined);
    };
    image.src = url;
  });
}

/** Binds the sections' tools: what each control does is set here once, whichever section asked for them. */
export function bindRichSharing(t: Translator): void {
  const input = document.getElementById("share-url") as HTMLInputElement | null;
  const container = input?.closest<HTMLElement>(".sharing-controls");
  if (!input || !container) return;
  const title = () => container.dataset["title"] ?? "";
  const failed = () => status(t.t("share.assetError"), "error");
  const qrButton = byId("share-qr");
  // On a public page the QR code and the card are the server's own pictures (a link); after a signature or while an
  // email confirmation is pending, where no request should follow the person's steps, they are drawn here.
  const drawnHere = qrButton.tagName !== "A";
  if (drawnHere)
    qrButton.addEventListener("click", async () => {
      const png = await drawPng(1024, 1024, (context) => {
        const modules = qrModules(input.value);
        drawQrTile(context, modules, 0, 0, qrTileSide(modules.length, 1024));
      });
      if (png) downloadBlob(png, petitionAssetFilename(input.value, "qr.png"));
      else failed();
    });

  const message = byId<HTMLTextAreaElement>("share-message");
  const signed = document.getElementById("share-supported") as HTMLInputElement | null;
  const known = cardData(t, title(), input.value);
  const compose = () =>
    shareMessage(t, {
      lead: t.t(signed?.checked ? "share.supported" : "share.neutral"),
      title: title(),
      url: input.value,
      received: known.received,
      goal: known.goal,
      urgency: known.text.urgency || undefined,
    });
  message.value = compose();
  signed?.addEventListener("change", () => (message.value = compose()));
  const send = byId("share-message-send");
  show(send, typeof navigator.share === "function");
  send.addEventListener("click", () =>
    shareOrElse({ title: title(), text: message.value, url: input.value }, () => copyByHand(message, t)),
  );
  byId("share-message-copy").addEventListener("click", () => void copyField(message, t));

  const preview = byId("share-preview");
  const saveCard = preview.firstElementChild!;
  let card: { blob: Blob; url: string } | undefined;
  byId("share-card").addEventListener("click", async () => {
    // The same layout (`socialCardSvg`) either way.
    const blob = drawnHere
      ? await cardPng(cardData(t, title(), input.value))
      : await fetch(`${new URL(input.value).pathname}/partilhar/preview.png?lang=${document.documentElement.lang}`, {
          signal: AbortSignal.timeout(30_000),
        })
          .then((response) => (response.ok ? response.blob() : undefined))
          .catch(() => undefined);
    if (!blob) return failed();
    if (card) URL.revokeObjectURL(card.url);
    card = { blob, url: URL.createObjectURL(blob) };
    preview.replaceChildren(element("img", { src: card.url, alt: t.t("share.cardPreview") }), saveCard);
    show(preview);
  });
  byId("share-card-save").addEventListener("click", () => {
    if (card) downloadBlob(card.blob, petitionAssetFilename(input.value, "card.png"));
  });

  const flyer = byId<HTMLButtonElement>("share-flyer");
  flyer.addEventListener("click", async () => {
    flyer.disabled = true;
    status(t.t("share.flyerPreparing"));
    try {
      const card = cardData(t, title(), input.value);
      const spec: FlyerSpec = {
        siteName: card.siteName,
        headline: t.t("share.flyerHeadline"),
        title: title(),
        ...(card.summary ? { summary: card.summary } : {}),
        ...(card.author ? { authorName: card.author.name, author: `${card.text.by} ${card.author.name}` } : {}),
        ...(card.text.deadline ? { deadline: card.text.deadline } : {}),
        scan: t.t("share.flyerScan"),
        free: t.t("share.flyerFree"),
        lang: t.locale,
        address: input.value.replace(/^https?:\/\//, ""),
        modules: qrModules(input.value),
        brand: siteBrand(),
      };
      downloadBlob(await flyerPdf(spec), petitionAssetFilename(input.value, "flyer-a5.pdf"));
      status("");
    } catch {
      failed();
    } finally {
      flyer.disabled = false;
    }
  });

  const badge = document.getElementById("share-badge") as HTMLDetailsElement | null;
  if (badge)
    bindSupportBadge(badge, t, title(), input.value, {
      siteName: known.siteName,
      brand: siteBrand(),
      modules: qrModules(input.value),
    });
}
