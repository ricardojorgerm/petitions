// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Draws signer field inputs in the browser with the markup the server's pages use. */
import type { FieldDefinition } from "@petitions/core/field-model";
import type { Translator } from "@petitions/core/i18n";
import { replaceWithMarkup } from "../site/dom.ts";
import { fieldInputs } from "@petitions/rendering";

export function renderFieldInputs(
  container: HTMLElement,
  fields: readonly FieldDefinition[],
  t: Translator,
  prefix: string,
): void {
  replaceWithMarkup(container, fieldInputs(t, fields, prefix).value);
}
