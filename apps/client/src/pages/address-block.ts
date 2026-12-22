// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An address as plain boxes: the region pack says which boxes there are, in what order and on which line; the field
 * says which of them its petition asks for. The value is one text, a line for each box. The editor's settings for the
 * field are here too, loaded only where an address is asked or set up.
 */
import { MAX_FIELD_OPTIONS, type AddressPartId, type AddressSelection } from "@petitions/core/field-model";
import { addressBoxes, addressDefaults, addressText } from "../lib/signing/address.ts";
import { element, restorePreUpgradeValue } from "../lib/site/dom.ts";
import { readPageData } from "../lib/site/page.ts";

const { t, data } = readPageData();
const parts = data.addressParts ?? [];
const option = (town: string) => new Option(town);
const startsWith = (prefix: string) => t.t("fields.address.postcodeStart", { prefix });

class AddressBlock extends HTMLElement {
  static observedAttributes = ["aria-invalid"];
  #address: AddressSelection = { parts: [] };
  #boxes: (HTMLInputElement | HTMLSelectElement)[] = [];
  #defaults: string[] = [];

  connectedCallback(): void {
    if (this.#boxes.length) return;
    const address = JSON.parse(this.dataset["address"] ?? "{}") as Partial<AddressSelection>;
    const asked = parts.filter((part) => address.parts?.includes(part.id));
    this.#address = { ...address, parts: asked.map((part) => part.id) };
    this.#defaults = addressDefaults(this.#address, parts);
    const rows = new Map<number, HTMLElement>();
    for (const part of asked) {
      const id = `${this.id}-${part.id}`;
      const attributes = { id, autocomplete: part.autocomplete, maxlength: "90" };
      // What the petition requires shows in the box itself: the towns as a list, the country fixed, and the
      // start of the postal code in a line under its box.
      const box =
        part.id === "town" && address.towns
          ? element("select", attributes, new Option(t.t("fields.area.choose"), ""), ...address.towns.map(option))
          : element("input", attributes);
      if (part.id === "country" && address.country !== undefined) (box as HTMLInputElement).readOnly = true;
      const start = part.id === "postcode" && address.postcodePrefix;
      const hint = start ? [element("span", { class: "hint", id: `${id}-hint` }, startsWith(start))] : [];
      const description = [this.getAttribute("aria-describedby"), ...hint.map((line) => line.id)].join(" ").trim();
      if (description) box.setAttribute("aria-describedby", description);
      const row = rows.get(part.line) ?? element("div", { class: "row" });
      row.append(
        element("div", {}, element("label", { class: "sub-label", for: id }, t.t(part.labelKey)), box, ...hint),
      );
      rows.set(part.line, row);
      this.#boxes.push(box);
    }
    // A block of its own under the field's name, which is floated (style.css, `legend`).
    this.style.display = "block";
    this.replaceChildren(...rows.values());
    // Moving from one box to the next is not leaving the address: the form checks it once focus is outside.
    this.addEventListener("focusout", (event) => {
      if (this.contains(event.relatedTarget as Node | null)) event.stopPropagation();
    });
    // A value set before this script ran is shown now, and the form checks it again as these boxes read it.
    restorePreUpgradeValue(this);
    if (this.value) this.dispatchEvent(new Event("recordtypechange", { bubbles: true }));
    else this.value = "";
    this.attributeChangedCallback();
  }

  attributeChangedCallback(): void {
    const invalid = this.getAttribute("aria-invalid") ?? "false";
    for (const box of this.#boxes) box.setAttribute("aria-invalid", invalid);
  }

  set value(text: string) {
    const lines = addressBoxes(text, this.#address, parts);
    for (const [index, box] of this.#boxes.entries()) box.value = lines[index]!;
  }

  /** One line for each box; "" while the block holds nothing but what it started with. */
  get value(): string {
    return addressText(
      this.#boxes.map((box) => box.value),
      this.#defaults,
    );
  }

  override focus(options?: FocusOptions): void {
    (this.#boxes.find((box) => !box.value) ?? this.#boxes[0])?.focus(options);
  }
}

/**
 * The author's settings for the address: which parts the petition asks for and, under each part asked, what
 * the petition accepts there (nothing typed accepts anything).
 */
class AddressConfig extends HTMLElement {
  #enabled: HTMLInputElement | null | undefined;
  #asked: HTMLInputElement[] = [];
  #accepted: (HTMLInputElement | HTMLTextAreaElement)[] = [];

  connectedCallback(): void {
    if (this.#asked.length) return;
    this.#enabled = this.closest("fieldset")?.querySelector<HTMLInputElement>('input[name="field"]');
    this.#enabled?.addEventListener("change", () => this.#sync());
    // Each keystroke is a change for the editor, so the note that the field became required shows as the
    // restriction is typed, not as the author reaches for the next button.
    this.addEventListener("input", () => {
      this.#sync();
      this.dispatchEvent(new Event("change", { bubbles: true }));
    });
    this.append(element("p", { class: "hint" }, t.t("fields.area.collect")));
    for (const part of parts) {
      const box = element("input", { type: "checkbox" });
      box.checked = true;
      const id = `address-only-${part.id}`;
      const accepted =
        part.id === "town"
          ? element("textarea", { id, rows: "3" })
          : element("input", { id, maxlength: part.id === "country" ? "60" : "10" });
      this.#asked.push(box);
      this.#accepted.push(accepted);
      this.append(
        element("label", { class: "check" }, box, t.t(part.labelKey)),
        element("label", { for: id }, t.t(`fields.address.only.${part.id}`)),
        accepted,
      );
    }
    restorePreUpgradeValue(this);
    this.#sync();
  }

  /** The settings show while the address is asked for, and a part's restriction while the part is. */
  #sync(): void {
    this.hidden = !this.#enabled?.checked;
    for (const [index, accepted] of this.#accepted.entries())
      accepted.hidden = (accepted.previousElementSibling as HTMLElement).hidden = !this.#asked[index]!.checked;
  }

  /** What is typed for a part, one entry a line; nothing for a part not asked. */
  #only(id: AddressPartId): string[] {
    const index = parts.findIndex((part) => part.id === id);
    const text = this.#asked[index]?.checked ? this.#accepted[index]!.value : "";
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  get value(): AddressSelection {
    const [country] = this.#only("country");
    const towns = this.#only("town");
    const [postcodePrefix] = this.#only("postcode");
    return {
      parts: parts.filter((_, index) => this.#asked[index]!.checked).map((part) => part.id),
      ...(country ? { country } : {}),
      ...(towns.length ? { towns } : {}),
      ...(postcodePrefix ? { postcodePrefix } : {}),
    };
  }

  set value(address: AddressSelection | undefined) {
    const only = { country: address?.country, town: address?.towns?.join("\n"), postcode: address?.postcodePrefix };
    for (const [index, part] of parts.entries()) {
      this.#asked[index]!.checked = address?.parts.includes(part.id) ?? true;
      this.#accepted[index]!.value = only[part.id] ?? "";
    }
    this.#sync();
  }

  /** Why these settings cannot be published, as a message's key: no part asked, or a list of towns not accepted. */
  get problem(): string | undefined {
    if (this.hidden) return undefined;
    const towns = this.#only("town");
    if (!this.value.parts.length) return "fields.address.noParts";
    return towns.length > MAX_FIELD_OPTIONS ||
      new Set(towns).size < towns.length ||
      towns.some((town) => town.length > 60)
      ? "fields.address.towns"
      : undefined;
  }

  override focus(): void {
    (this.value.parts.length ? this.#accepted[parts.findIndex((part) => part.id === "town")] : this.#asked[0])?.focus();
  }
}

customElements.define("address-block", AddressBlock);
customElements.define("address-config", AddressConfig);
