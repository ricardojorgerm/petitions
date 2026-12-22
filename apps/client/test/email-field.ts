// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** An email field as a signer form could hold one: authors cannot add it, but review and delivery still handle it. */
import type { FieldDefinition } from "@petitions/core";

export const EMAIL_FIELD: FieldDefinition = {
  id: "email",
  type: "email",
  label: { en: "Email" },
  inputmode: "email",
  required: false,
  validators: [{ id: "pt/email", version: 1 }],
  normalizer: { id: "pt/email", version: 1 },
  reviewRole: "email",
  privacyClass: "contact",
  retention: "until-purge",
};
