// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The HTML part of the confirmation emails: the same words as the text part, one button and a copyable fallback.
 * The link's secret is in the fragment, and neither part names a petition, so the email never says what was signed.
 */
import type { Translator } from "@petitions/core";
import { BRAND, MARK_STROKE, SIGNING_MARK } from "@petitions/core/brand";
import { boldLead, escapeHtml, html, brandImagesOn, raw } from "@petitions/rendering";
import type { BrandFiles, BrandImage } from "../brand-files.ts";

/** The plain-text part: the same words as the HTML, in the same order, with the link on its own line. */
export function confirmationEmailText(t: Translator, link: string, kind: "signature" | "withdrawal"): string {
  const prefix = kind === "withdrawal" ? "email.withdraw" : "email.confirm";
  return [
    t.t(`${prefix}.subject`),
    "",
    `${t.t("common.sameDevice")} ${t.t(`${prefix}.html.lead`)}`,
    "",
    `${t.t(`${prefix}.html.button`)}:`,
    link,
    "",
    `${t.t("email.html.expiry")} ${t.t("email.html.ignore")}`,
    "",
    t.t("email.html.why"),
    "",
  ].join("\n");
}

/** The operator's images in the header band, which is in the accent, a dark surface. */
const bandImages = (brand: BrandFiles) => {
  const { logo, nameImage } = brandImagesOn(brand, true);
  return { logo, nameImage };
};
type BandImage = keyof ReturnType<typeof bandImages>;
/** They are PNGs attached to the message (mail apps block SVG and fetch no images). */
export const emailImages = (brand: BrandFiles) =>
  Object.entries(bandImages(brand)).flatMap(([cid, image]) =>
    image ? [{ cid, filename: `${cid}.png`, content: image.png }] : [],
  );
/** An attached image in the header band: the name 28 pixels high, the logo `scale` times that. */
const bandImage = (cid: BandImage, { aspect }: BrandImage, alt: string, scale = 1) =>
  html`<img
    src="cid:${cid}"
    width="${String(Math.round(28 * scale * aspect))}"
    height="${String(Math.round(28 * scale))}"
    alt="${alt}"
    style="display:inline-block;margin-right:10px;vertical-align:middle;border:0"
  />`;

/** With the operator's images and name typeface where `brand` has them; mail apps load no font, so Georgia stands in. */
export function confirmationEmailHtml(
  t: Translator,
  link: string,
  kind: "signature" | "withdrawal",
  brand: BrandFiles = {},
): string {
  const { nameFont } = brand;
  const { logo, nameImage } = bandImages(brand);
  const colours = brand.colours?.drawn ?? BRAND;
  const prefix = kind === "withdrawal" ? "email.withdraw" : "email.confirm";
  return html`<!doctype html>
    <html lang="${t.locale}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="x-apple-disable-message-reformatting" />
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <title>${t.t(`${prefix}.subject`)}</title>
        <style>
          @media (prefers-color-scheme: dark) {
            .page {
              background: #0d1117 !important;
              color: #e6edf3 !important;
            }
            .card {
              background: #161b22 !important;
              border-color: #30363d !important;
            }
            .note {
              color: #a6b0ba !important;
            }
            .link {
              color: ${colours.dark.link} !important;
              background: #0d1117 !important;
            }
          }
        </style>
      </head>
      <body
        class="page"
        bgcolor="#f6f8fa"
        style="margin:0;padding:16px;background:#f6f8fa;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1b1f24"
      >
        <!-- The preview line mail apps show next to the subject. -->
        <div style="display:none;max-height:0;overflow:hidden;opacity:0">${t.t(`${prefix}.preheader`)}</div>
        <table
          class="card"
          role="presentation"
          bgcolor="#ffffff"
          width="100%"
          cellpadding="0"
          cellspacing="0"
          style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #d0d7de;border-radius:12px"
        >
          <tr>
            <td
              bgcolor="${colours.light.accent}"
              style="padding:18px 24px;background:${colours.light.accent};border-radius:12px 12px 0 0;color:#ffffff;font-size:20px;font-weight:700"
            >
              ${
                logo
                  ? bandImage("logo", logo, "", brand.logoScale)
                  : html`<svg
                      width="28"
                      height="28"
                      viewBox="0 0 32 32"
                      role="img"
                      aria-label="${t.t("site.name")}"
                      style="display:inline-block;margin-right:10px;vertical-align:middle"
                    >
                      <rect width="32" height="32" rx="7" fill="#ffffff" />
                      <path
                        d="${SIGNING_MARK}"
                        fill="none"
                        stroke="${colours.light.accent}"
                        stroke-width="${String(MARK_STROKE)}"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>`
              }
              ${
                nameImage
                  ? bandImage("nameImage", nameImage, t.t("site.name"))
                  : html`<span
                      style="vertical-align:middle;font-family:'${nameFont?.family ?? "Libre Caslon Text"}',Georgia,serif;font-weight:700"
                      >${t.t("site.name")}</span
                    >`
              }
            </td>
          </tr>
          <tr>
            <td style="padding:24px">
              <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3">${t.t(`${prefix}.subject`)}</h1>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5">
                ${boldLead(t.t("common.sameDevice"))} ${t.t(`${prefix}.html.lead`)}
              </p>
              <!-- The button as a table cell with bgcolor: mail apps that ignore padding on links still show it. -->
              <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px">
                <tr>
                  <td bgcolor="${colours.light.accent}" style="border-radius:8px;background:${colours.light.accent}">
                    <a
                      href="${link}"
                      style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:17px;font-weight:700;text-decoration:none"
                      >${t.t(`${prefix}.html.button`)}</a
                    >
                  </td>
                </tr>
              </table>
              <p class="note" style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#4f5761">
                ${t.t("email.html.expiry")} ${t.t("email.html.ignore")}
              </p>
              <p class="note" style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#4f5761">
                ${t.t("email.html.fallback")}
              </p>
              <!-- The full link in a box of its own; on a narrow screen it breaks only after "/", "#" or ".". -->
              <p
                class="link"
                style="margin:0 0 20px;padding:10px 12px;border-radius:8px;background:#f6f8fa;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;color:${colours.light.accent}"
              >
                ${raw(escapeHtml(link).replace(/([/#.])/g, "$1<wbr />"))}
              </p>
              <p class="note" style="margin:0;font-size:14px;line-height:1.5;color:#4f5761">${t.t("email.html.why")}</p>
            </td>
          </tr>
        </table>
      </body>
    </html>`.value;
}
