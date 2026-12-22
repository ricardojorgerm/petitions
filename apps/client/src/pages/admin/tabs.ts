// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administration section's tabs, and the review tab's own sections under them: which one shows, and its
 * place in the address (`#admin/<tab>`, or `#admin/queue/<section>`) so Back and deep links work.
 */
import { element } from "../../lib/site/dom.ts";

export const TABS = ["queue", "petitions", "log", "settings"] as const;
export type Tab = (typeof TABS)[number];

/**
 * A row of tabs over their panels. A tab can be added at any time (a module's section arrives after the
 * site's own), and the arrow keys, Home and End move through the tabs in the order shown. A tab chosen
 * before it exists, from the address, is shown as soon as it is added.
 */
export class TabStrip {
  readonly list: HTMLElement;
  readonly panels = element("div");
  selected: string | undefined;
  private readonly entries = new Map<string, { tab: HTMLButtonElement; panel: HTMLElement }>();
  private wanted: string | undefined;
  private readonly prefix: string;
  private readonly chosen: () => void;

  constructor(prefix: string, className: string, chosen: () => void) {
    this.prefix = prefix;
    this.chosen = chosen;
    this.list = element("div", { role: "tablist", class: className });
  }

  /** The tab's panel, made the first time and the same element afterwards. */
  add(key: string, label: string): HTMLElement {
    const existing = this.entries.get(key);
    if (existing) return existing.panel;
    const tab = element(
      "button",
      {
        type: "button",
        role: "tab",
        id: `${this.prefix}-tab-${key}`,
        "aria-controls": `${this.prefix}-panel-${key}`,
        "aria-selected": "false",
        tabindex: "-1",
      },
      label,
    );
    const panel = element("section", {
      role: "tabpanel",
      id: `${this.prefix}-panel-${key}`,
      "aria-labelledby": tab.id,
    });
    panel.hidden = true;
    tab.addEventListener("click", () => this.select(key));
    tab.addEventListener("keydown", (event) => this.move(event, key));
    this.entries.set(key, { tab, panel });
    this.list.append(tab);
    this.panels.append(panel);
    if (this.wanted === key) this.select(key);
    return panel;
  }

  /** Takes a tab away; if it was showing, the first one shows instead. */
  remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.tab.remove();
    entry.panel.remove();
    this.entries.delete(key);
    if (this.selected !== key) return;
    this.selected = undefined;
    const first = this.entries.keys().next();
    if (!first.done) this.select(first.value);
  }

  tab(key: string): HTMLButtonElement | undefined {
    return this.entries.get(key)?.tab;
  }

  /** One tab at a time. A key not added yet is remembered, and shown when it is. */
  select(key: string, focus = false): void {
    const entry = this.entries.get(key);
    if (!entry) {
      this.wanted = key;
      return;
    }
    this.wanted = undefined;
    this.selected = key;
    for (const [name, { tab, panel }] of this.entries) {
      const active = name === key;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      panel.hidden = !active;
    }
    if (focus) entry.tab.focus();
    this.chosen();
  }

  private move(event: KeyboardEvent, key: string): void {
    const keys = [...this.entries.keys()];
    const index = keys.indexOf(key);
    const next =
      event.key === "ArrowRight"
        ? keys[(index + 1) % keys.length]
        : event.key === "ArrowLeft"
          ? keys[(index - 1 + keys.length) % keys.length]
          : event.key === "Home"
            ? keys[0]
            : event.key === "End"
              ? keys[keys.length - 1]
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    this.select(next, true);
  }
}

/** The address follows what shows, without adding a step to Back for each tab. */
function remember(): void {
  const tab = tabs.selected;
  if (!tab) return;
  const hash = tab === "queue" && sections.selected ? `#admin/queue/${sections.selected}` : `#admin/${tab}`;
  if (location.hash.startsWith("#admin") && location.hash !== hash) history.replaceState(null, "", hash);
}
export const tabs = new TabStrip("admin", "admin-tabs", remember);
/** The review tab's sections: the site's own, then any a module adds. */
export const sections = new TabStrip("admin-queue", "admin-tabs admin-sections", remember);

/** The tab and, for the review tab, the section the address names. */
export function placeFromHash(): { tab: Tab; section: string | undefined } {
  const [, name, section] = location.hash.split("/");
  return { tab: TABS.find((tab) => tab === name) ?? "queue", section: section || undefined };
}
