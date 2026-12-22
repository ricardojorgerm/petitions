// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An address block's text: one line for each part asked, in the region's order. What the boxes hold becomes text, and
 * text becomes boxes again, here.
 */
import type { AddressPart, AddressPartId, AddressSelection } from "@petitions/core/field-model";

/**
 * What each box holds before anyone types: the country the petition requires, or the part's default when the
 * block asks for more than that part. A default alone would be a box nobody has to fill, so alone it starts empty.
 */
export function addressDefaults(address: AddressSelection, parts: readonly AddressPart[]): string[] {
  return address.parts.map((id) =>
    id === "country" && address.country !== undefined
      ? address.country
      : (address.parts.length > 1 && parts.find((part) => part.id === id)?.default) || "",
  );
}

/**
 * The boxes as one text; "" while no box holds more than what it started with and some box is still empty. (A
 * required country asked for alone has no empty box: it is the text.)
 */
export function addressText(boxes: readonly string[], defaults: readonly string[]): string {
  const lines = boxes.map((box) => box.trim());
  const untouched = lines.every((line, index) => !line || line === defaults[index]);
  return untouched && defaults.includes("") ? "" : lines.join("\n");
}

/**
 * The boxes a text fills. A line for each of the region's parts, or for each part asked, goes by position.
 * Any other text gives only what a part's pattern recognises. A box left without a line holds its default, and
 * so does one whose line the petition's restriction refuses: a required country is always the one shown.
 */
export function addressBoxes(text: string, address: AddressSelection, parts: readonly AddressPart[]): string[] {
  const lines = text.split("\n").map((line) => line.trim());
  const whole = lines.length === parts.length;
  const defaults = addressDefaults(address, parts);
  const refused: Record<AddressPartId, (line: string) => boolean> = {
    country: () => address.country !== undefined,
    town: (line) => address.towns?.includes(line) === false,
    postcode: (line) => !line.startsWith(address.postcodePrefix ?? ""),
  };
  return address.parts.map((id, index) => {
    const position = whole
      ? parts.findIndex((part) => part.id === id)
      : lines.length === address.parts.length
        ? index
        : -1;
    const pattern = parts.find((part) => part.id === id)?.pattern;
    const found =
      position >= 0 ? lines[position] : pattern && lines.find((line) => new RegExp(`^${pattern}$`, "u").test(line));
    return (found && !refused[id](found) ? found : defaults[index]) || "";
  });
}

/**
 * The saved address after a form that asked for `asked` was filled with `text`: the lines asked for are the
 * form's, and the others stay as saved, so a petition that asks for less does not shorten a whole address. An
 * address left empty changes nothing.
 */
export function mergeSavedAddress(
  saved: unknown,
  text: string,
  asked: readonly AddressPartId[],
  parts: readonly AddressPart[],
): string {
  const kept = typeof saved === "string" ? saved.split("\n") : [];
  const lines = text.split("\n");
  if (!text) return kept.join("\n");
  return parts
    .map((part, index) => lines[asked.indexOf(part.id)] ?? (kept.length === parts.length ? kept[index] : ""))
    .join("\n");
}
