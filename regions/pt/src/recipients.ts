// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Recipient suggestions for the petition editor. Free text is always
 * allowed; suggestions only save typing and carry the legal form hint.
 */
import type { RecipientSuggestion } from "@petitions/core";

/** Portugal's legal routes: a petition to parliament, to another authority, or a citizens' legislative initiative. */
export interface PortugueseRecipient extends RecipientSuggestion {
  form: "ar-petition" | "authority-petition" | "citizens-initiative";
}

export const RECIPIENTS: readonly PortugueseRecipient[] = [
  {
    id: "par",
    name: "Presidente da Assembleia da República",
    form: "ar-petition",
  },
  {
    id: "ar-ilc",
    name: "Assembleia da República (iniciativa legislativa de cidadãos)",
    form: "citizens-initiative",
  },
  { id: "pr", name: "Presidente da República", form: "authority-petition" },
  { id: "pm", name: "Primeiro-Ministro", form: "authority-petition" },
  {
    id: "governo",
    name: "Governo da República Portuguesa",
    form: "authority-petition",
  },
  { id: "provedor", name: "Provedor de Justiça", form: "authority-petition" },
  {
    id: "alra-acores",
    name: "Assembleia Legislativa da Região Autónoma dos Açores",
    form: "authority-petition",
  },
  {
    id: "alra-madeira",
    name: "Assembleia Legislativa da Região Autónoma da Madeira",
    form: "authority-petition",
  },
  { id: "am", name: "Assembleia Municipal de …", form: "authority-petition" },
  { id: "cm", name: "Câmara Municipal de …", form: "authority-petition" },
  {
    id: "af",
    name: "Assembleia de Freguesia de …",
    form: "authority-petition",
  },
];

/** Suggested milestones for petitions to the Assembleia da República (Lei 43/90, art. 17.º, 21.º, 24.º, 24.º-A, 26.º). */
export const AR_MILESTONES = [100, 1000, 2500, 7500] as const;
