// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The goal bar: one fill drawn as inline SVG (the CSP allows a width attribute, not an inline style), with a tick for
 * every goal passed. With a label it is a `progressbar` named by the line under it.
 */
import { html, type SafeHtml } from "./safe-html.ts";

const round = (value: number) => String(Math.round(value * 100) / 100);

export function meter(
  value: number,
  max: number,
  options: {
    ticks?: readonly number[];
    labelledBy?: string;
    /** A name of its own (the count against the goal), when no visible line names it. */
    label?: string;
    small?: boolean;
  } = {},
): SafeHtml {
  const share = (amount: number) => (max > 0 ? Math.min(100, Math.max(0, (amount / max) * 100)) : 0);
  const ticks = (options.ticks ?? []).filter((tick) => tick > 0 && tick < max);
  // A few signatures towards a large goal still show as a sliver (about 4px on a phone), never as nothing.
  const fill = value > 0 ? Math.max(share(value), 1.5) : 0;
  return html`<span class="meter-wrap">
    <span
      class="${options.small ? "meter meter-small" : "meter"}"
      ${
        options.labelledBy || options.label
          ? html`role="progressbar" aria-valuemin="0" aria-valuemax="${String(max)}"
            aria-valuenow="${String(Math.min(value, max))}"
            ${
              options.labelledBy
                ? html`aria-labelledby="${options.labelledBy}"`
                : html`aria-label="${options.label ?? ""}"`
            }`
          : html`aria-hidden="true"`
      }
    >
      <svg class="meter-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
        <rect class="meter-fill" x="0" y="0" width="${round(fill)}" height="10"></rect>
        ${ticks.map(
          (tick) =>
            html`<line class="meter-tick" x1="${round(share(tick))}" x2="${round(share(tick))}" y1="0" y2="10">
            </line>`,
        )}
      </svg>
    </span>
  </span>`;
}
