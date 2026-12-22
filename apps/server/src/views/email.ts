// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The HTML part of the confirmation emails: the same words as the text part, one button and a copyable fallback.
 * The link's secret is in the fragment, and neither part names a petition, so the email never says what was signed.
 */
import type { Translator } from "@petitions/core";
import { BRAND, MARK_STROKE, SIGNING_MARK } from "@petitions/core/brand";
import { boldLead, html, brandImagesOn } from "@petitions/rendering";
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

/** The operator's images in the header: on the accent, a dark surface, or on the email's own ground in either theme. */
const headerImages = (brand: BrandFiles) => {
  const { logo, nameImage } = brandImagesOn(brand, !brand.plainEmail);
  const { logoDark, nameImageDark } = brand.plainEmail ? brand : {};
  return { logo, nameImage, logoDark, nameImageDark };
};
/** They are PNGs attached to the message (mail apps block SVG and fetch no images). */
export const emailImages = (brand: BrandFiles) =>
  Object.entries(headerImages(brand)).flatMap(([cid, image]) =>
    image ? [{ cid, filename: `${cid}.png`, content: image.png }] : [],
  );
/**
 * An attached image in the header: the name 28 pixels high, the logo `scale` times that. The size is given twice:
 * Outlook reads the attributes, and Apple Mail the style. `theme`: the one it is for, where each has its own.
 */
const headerImage = (cid: string, { aspect }: BrandImage, alt: string, scale = 1, theme = "") => {
  const width = String(Math.round(28 * scale * aspect));
  const height = String(Math.round(28 * scale));
  return html`<img
    src="cid:${cid}"
    width="${width}"
    height="${height}"
    alt="${alt}"
    class="${theme}"
    style="${theme === "on-dark" ? "display:none;mso-hide:all" : "display:block"};width:${width}px;height:${height}px;border:0"
  />`;
};

/** The colours of an email with a band: the site's own are in the band, the button and the links. */
const NEUTRAL = {
  light: { page: "#f6f8fa", tone: "#ffffff", text: "#1b1f24", muted: "#4f5761", border: "#d0d7de" },
  dark: { page: "#0d1117", tone: "#161b22", text: "#e6edf3", muted: "#a6b0ba", border: "#30363d" },
};

/** With the operator's images and name typeface where `brand` has them; mail apps load no font, so Georgia stands in. */
export function confirmationEmailHtml(
  t: Translator,
  link: string,
  kind: "signature" | "withdrawal",
  brand: BrandFiles = {},
): string {
  const { nameFont, textFont, plainEmail } = brand;
  const images = headerImages(brand);
  const { light, dark } = plainEmail ?? NEUTRAL;
  const radius = (own: number) => `${plainEmail ? (brand.cornerRadius ?? 0) : own}px`;
  const font = plainEmail && textFont ? `'${textFont.family}',` : "";
  const picture = (one: "logo" | "nameImage", image: BrandImage, alt: string, scale?: number) => {
    const other = images[`${one}Dark`];
    return html`${headerImage(one, image, alt, scale, other && "on-light")}
    ${other ? headerImage(`${one}Dark`, other, alt, scale, "on-dark") : ""}`;
  };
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
              background: ${dark.page} !important;
              color: ${dark.text} !important;
            }
            .card {
              background: ${dark.tone} !important;
              border-color: ${dark.border} !important;
            }
            .note {
              color: ${dark.muted} !important;
            }
            .link {
              color: ${colours.dark.link} !important;
              background: ${dark.page} !important;
            }
            .on-light {
              display: none !important;
            }
            .on-dark {
              display: block !important;
            }
          }
        </style>
      </head>
      <body
        class="page"
        bgcolor="${light.page}"
        style="margin:0;padding:16px;background:${light.page};font-family:${font}system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:${light.text}"
      >
        <!-- The preview line mail apps show next to the subject. -->
        <div style="display:none;max-height:0;overflow:hidden;opacity:0">${t.t(`${prefix}.preheader`)}</div>
        <table
          class="card"
          role="presentation"
          bgcolor="${light.tone}"
          width="100%"
          cellpadding="0"
          cellspacing="0"
          style="max-width:720px;margin:0 auto;background:${light.tone};border:1px solid ${light.border};border-radius:${radius(12)}"
        >
          <tr>
            <td
              style="${
                plainEmail
                  ? "padding:24px 24px 0"
                  : `padding:18px 24px;background:${colours.light.accent};border-radius:12px 12px 0 0;color:#ffffff`
              }"
            >
              <!-- In cells: mail apps do not agree on where a picture sits in a line of text. -->
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td valign="middle" style="padding-right:10px">
                    ${
                      images.logo
                        ? picture("logo", images.logo, "", brand.logoScale)
                        : html`<svg
                            width="28"
                            height="28"
                            viewBox="0 0 32 32"
                            role="img"
                            aria-label="${t.t("site.name")}"
                            style="display:block"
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
                  </td>
                  <td valign="middle" style="font-size:20px;font-weight:700">
                    ${
                      images.nameImage
                        ? picture("nameImage", images.nameImage, t.t("site.name"))
                        : html`<span
                            style="font-family:'${nameFont?.family ?? "Libre Caslon Text"}',Georgia,serif;font-weight:700"
                            >${t.t("site.name")}</span
                          >`
                    }
                  </td>
                </tr>
              </table>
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
                  <td
                    bgcolor="${colours.light.accent}"
                    style="border-radius:${radius(8)};background:${colours.light.accent}"
                  >
                    <a
                      href="${link}"
                      style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:17px;font-weight:700;text-decoration:none"
                      >${t.t(`${prefix}.html.button`)}</a
                    >
                  </td>
                </tr>
              </table>
              <p class="note" style="margin:0 0 8px;font-size:14px;line-height:1.5;color:${light.muted}">
                ${t.t("email.html.expiry")} ${t.t("email.html.ignore")}
              </p>
              <p class="note" style="margin:0 0 8px;font-size:14px;line-height:1.5;color:${light.muted}">
                ${t.t("email.html.fallback")}
              </p>
              <!-- The full link in a box of its own. It breaks anywhere: unbroken, it would widen the whole email. -->
              <p
                class="link"
                style="margin:0 0 20px;padding:10px 12px;border-radius:${radius(8)};background:${light.page};font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;word-break:break-all;color:${colours.light.accent}"
              >
                ${link}
              </p>
              <p class="note" style="margin:0;font-size:14px;line-height:1.5;color:${light.muted}">
                ${t.t("email.html.why")}
              </p>
            </td>
          </tr>
        </table>
      </body>
    </html>`.value;
}
