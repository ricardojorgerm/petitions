// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Location choices stay in the browser. Each picker loads the same public, versioned catalog's names; its levels
 * (how many, what each is called, how long its codes are, which a petition collects) are the region pack's,
 * from the page's data.
 */
import { areaLevelOf, type AreaLevel, type AreaSelection } from "@petitions/core/field-model";
import { element, restorePreUpgradeValue } from "../lib/site/dom.ts";
import { readPageData } from "../lib/site/page.ts";
import { publicFetch } from "../workers/site-fetch.ts";

const { t, data } = readPageData();
const descriptor = (catalog: string | undefined) => data.areaCatalogs?.[catalog ?? ""];
const levelsOf = (catalog: string | undefined): readonly AreaLevel[] => descriptor(catalog)?.levels ?? [];
const catalogs = new Map<string, Promise<Record<string, string>>>();
const caption = (key: string) => t.t(`fields.area.${key}`);
// Names are ordered as the page's reader expects, in the page's language.
const collator = new Intl.Collator(t.locale);
const areaCodeFromValue = (value: string) => value.split(" · ", 1)[0] ?? "";

function loadCatalog(id: string): Promise<Record<string, string>> {
  if (!/^[a-z0-9-]{1,60}$/.test(id)) return Promise.reject(new Error("invalid catalog"));
  let catalog = catalogs.get(id);
  if (!catalog) {
    catalog = publicFetch(`/static/build/areas/${id}.json`)
      .then((response) => {
        if (!response.ok) throw new Error("missing catalog");
        return response.json() as Promise<Record<string, string>>;
      })
      .catch((error: unknown) => {
        catalogs.delete(id);
        throw error;
      });
    catalogs.set(id, catalog);
  }
  return catalog;
}

class AreaPicker extends HTMLElement {
  static observedAttributes = ["aria-invalid"];
  #catalog?: Record<string, string>;
  #levels: readonly AreaLevel[] = [];
  #controls: HTMLSelectElement[] = [];
  #labels: HTMLLabelElement[] = [];
  #requestedValue = "";
  #notice = element("p", { class: "hint", role: "status" });
  #retry = element("button", { type: "button", class: "secondary", hidden: "" }, caption("retry"));

  connectedCallback(): void {
    if (this.#notice.parentElement) return;
    const hadFocus = this.contains(document.activeElement);
    restorePreUpgradeValue(this);
    this.#retry.addEventListener("click", () => void this.#load());
    this.replaceChildren(this.#notice, this.#retry);
    void this.#load().then(() => {
      if (hadFocus && document.activeElement === document.body) this.focus();
    });
  }

  attributeChangedCallback(): void {
    const invalid = this.getAttribute("aria-invalid") ?? "false";
    for (const control of this.#controls) control.setAttribute("aria-invalid", invalid);
  }

  async #load(): Promise<void> {
    this.#retry.hidden = true;
    this.#notice.textContent = caption("loading");
    this.#levels = levelsOf(this.dataset["catalog"]);
    try {
      if (!this.#levels.length) throw new Error("no levels");
      this.#catalog = await loadCatalog(this.dataset["catalog"] ?? "");
    } catch {
      this.#notice.textContent = caption("unavailable");
      this.#retry.hidden = false;
      return;
    }
    const requiredAreaCode = this.dataset["requiredAreaCode"];
    const label = requiredAreaCode && this.#catalog[requiredAreaCode];
    this.#notice.textContent = label ? t.t("fields.area.mustMatch", { area: this.#name(requiredAreaCode) }) : "";
    this.#notice.hidden = !this.#notice.textContent;
    for (const [index, level] of this.#levels.entries()) {
      const id = `${this.id}-${level.id}`;
      const select = element("select", { id, autocomplete: "off" });
      const label = element("label", { for: id }, t.t(level.labelKey));
      const description = this.getAttribute("aria-describedby");
      if (description) select.setAttribute("aria-describedby", description);
      select.addEventListener("input", () => this.#populate(index + 1));
      select.addEventListener("change", () => this.dispatchEvent(new Event("recordtypechange", { bubbles: true })));
      this.#controls.push(select);
      this.#labels.push(label);
      this.append(label, select);
    }
    this.#restore();
    this.attributeChangedCallback();
  }

  /** An area's name, with its parent's after it below the first level that can be collected. */
  #name(code: string): string {
    const name = this.#catalog?.[code] ?? "";
    const level = areaLevelOf(this.#levels, code);
    const parent = level && this.#levels[this.#levels.indexOf(level) - 1];
    return parent?.collect ? `${name} (${this.#catalog?.[code.slice(0, parent.codeLength)] ?? ""})` : name;
  }

  /** The position of the level collected: a picker shows its levels down to it. */
  #collected(): number {
    return this.#levels.findIndex((level) => level.id === this.dataset["level"]);
  }

  #populate(start: number, saved = ""): void {
    const catalog = this.#catalog;
    if (!catalog) return;
    for (let i = start; i < this.#controls.length; i++) {
      const select = this.#controls[i]!;
      const parent = this.#controls[i - 1]?.value ?? "";
      select.replaceChildren(new Option(caption("choose"), ""));
      const length = this.#levels[i]!.codeLength;
      const picked = saved.slice(0, length);
      select.disabled = i > 0 && !parent;
      if (select.disabled) continue;
      const options = Object.entries(catalog)
        .filter(([code]) => code.length === length && code.startsWith(parent))
        .sort(([, a], [, b]) => collator.compare(a, b));
      for (const [code, name] of options) select.add(new Option(name, code));
      if (options.some(([code]) => code === picked)) select.value = picked;
    }
    // The levels below the one collected are not asked for.
    const collected = this.#collected();
    for (const [i, select] of this.#controls.entries()) this.#labels[i]!.hidden = select.hidden = i > collected;
  }

  #restore(): void {
    this.#populate(0, areaCodeFromValue(this.#requestedValue));
  }

  set value(value: string) {
    this.#requestedValue = value;
    this.#restore();
  }

  /**
   * The area chosen, as `<code> · <name>`: "" with nothing chosen, "-" with a choice not finished. A signer chooses
   * down to the level collected; an author requiring one area (`data-target`) may stop at any level that can be
   * collected, down to that one. Until the list loads, the value it was given, so a save meanwhile keeps it.
   */
  get value(): string {
    if (!this.#catalog || this.#controls.length === 0) return this.#requestedValue;
    const values = this.#controls.map((control) => control.value);
    if (!values[0]) return "";
    const collected = this.#collected();
    let deepest = 0;
    while (deepest < collected && values[deepest + 1]) deepest++;
    const level = this.#levels[deepest];
    const finished = deepest === collected || (this.hasAttribute("data-target") && level?.collect === true);
    const picked = finished ? values[deepest]! : "";
    return picked ? `${picked} · ${this.#name(picked)}` : "-";
  }

  override focus(options?: FocusOptions): void {
    const choices = this.#controls.filter((control) => !control.hidden && !control.disabled);
    (choices.find((control) => !control.value) ?? choices.at(-1) ?? this.#retry).focus(options);
  }
}

class AreaConfig extends HTMLElement {
  #picker?: AreaPicker;
  #enabled: HTMLInputElement | undefined;
  #requestedValue: AreaSelection | undefined;
  #level = element("select", { id: "area-collection" });
  /** The levels a petition can collect at, the deepest chosen to begin with. */
  #collectable = (): AreaLevel[] => levelsOf(this.dataset["catalog"]).filter((level) => level.collect);

  connectedCallback(): void {
    if (this.childNodes.length) return;
    for (const level of this.#collectable()) this.#level.add(new Option(t.t(level.labelKey), level.id));
    this.#level.value = this.#collectable().at(-1)?.id ?? "";
    this.#enabled = this.closest("fieldset")?.querySelector<HTMLInputElement>('input[name="field"]') ?? undefined;
    this.#enabled?.addEventListener("change", () => this.#sync());
    this.#level.addEventListener("input", () => {
      const picker = this.#picker!;
      const selected = picker.value;
      picker.dataset["level"] = this.#level.value;
      picker.value = selected;
    });
    this.append(element("label", { for: this.#level.id }, caption("collect")), this.#level);
    restorePreUpgradeValue(this);
    this.#sync();
  }

  #sync(): void {
    this.hidden = !this.#enabled?.checked;
    if (this.hidden || this.#picker) return;
    this.#picker = document.createElement("area-picker") as AreaPicker;
    this.#picker.id = "area-target";
    this.#picker.dataset["catalog"] = this.dataset["catalog"] ?? "";
    this.#picker.dataset["target"] = "";
    const targetKey = descriptor(this.dataset["catalog"])?.targetKey;
    this.append(element("p", { class: "hint" }, targetKey ? t.t(targetKey) : ""), this.#picker);
    this.value = this.#requestedValue;
  }

  get value(): AreaSelection | undefined {
    if (!this.#picker) return this.#requestedValue;
    const requiredAreaCode = areaCodeFromValue(this.#picker.value);
    return {
      catalog: this.dataset["catalog"] ?? "",
      level: this.#level.value,
      ...(requiredAreaCode && requiredAreaCode !== "-" ? { requiredAreaCode } : {}),
    };
  }

  set value(value: AreaSelection | undefined) {
    this.#requestedValue = value;
    this.#level.value = value?.level ?? this.#collectable().at(-1)?.id ?? "";
    this.#sync();
    if (this.#picker) {
      this.#picker.dataset["level"] = this.#level.value;
      this.#picker.value = value?.requiredAreaCode ?? "";
    }
  }

  get invalid(): boolean {
    return !this.hidden && this.#picker?.value === "-";
  }

  override focus(): void {
    this.#picker?.focus();
  }
}

customElements.define("area-picker", AreaPicker);
customElements.define("area-config", AreaConfig);
