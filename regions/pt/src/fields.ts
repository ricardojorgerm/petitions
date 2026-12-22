// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The Portuguese signer-field catalog. Authors pick from these; the
 * recommended ones are pre-ticked with a reason, never forced.
 */
import type { FieldDefinition } from "@petitions/core";
import { ADDRESS_PARTS } from "./address.ts";
import { ELECTORAL_AREA_CATALOG } from "./areas.ts";

const pluginReference = (id: string) => ({ id: `pt/${id}`, version: 1 });

export const FIELD_CATALOG: readonly FieldDefinition[] = [
  {
    id: "fullName",
    type: "personName",
    labelKey: "pt.fields.fullName",
    helpKey: "pt.fields.fullName.help",
    autocomplete: "name",
    inputmode: "text",
    required: true,
    validators: [pluginReference("full-name"), pluginReference("full-name-surname")],
    normalizer: pluginReference("person-name"),
    reviewRole: "name",
    recommended: { reasonKey: "pt.fields.recommended.law" },
    privacyClass: "identity",
    retention: "until-purge",
  },
  {
    id: "identityDocument",
    type: "identityDocument",
    labelKey: "pt.fields.identityDocument",
    helpKey: "pt.fields.identityDocument.help",
    inputmode: "text",
    required: true,
    validators: [],
    normalizer: pluginReference("document"),
    reviewRole: "document",
    recommended: { reasonKey: "pt.fields.recommended.law" },
    privacyClass: "identity",
    retention: "until-purge",
    documentTypes: [
      {
        id: "cc",
        labelKey: "pt.documents.cc",
        shortLabelKey: "pt.documents.cc.short",
        validators: [pluginReference("cartao-cidadao")],
      },
      {
        id: "bi",
        labelKey: "pt.documents.bi",
        shortLabelKey: "pt.documents.bi.short",
        validators: [pluginReference("bilhete-identidade")],
      },
      {
        id: "passport",
        labelKey: "pt.documents.passport",
        shortLabelKey: "pt.documents.passport.short",
        validators: [pluginReference("passport")],
      },
      {
        id: "residence",
        labelKey: "pt.documents.residence",
        shortLabelKey: "pt.documents.residence.short",
        validators: [pluginReference("titulo-residencia")],
      },
      {
        id: "other",
        labelKey: "pt.documents.other",
        shortLabelKey: "pt.documents.other.short",
        validators: [pluginReference("other-document")],
      },
    ],
  },
  {
    id: "birthDate",
    type: "date",
    labelKey: "pt.fields.birthDate",
    helpKey: "pt.fields.birthDate.help",
    autocomplete: "bday",
    required: false,
    validators: [pluginReference("birth-date")],
    reviewRole: "none",
    privacyClass: "identity",
    retention: "until-purge",
  },
  {
    id: "electoralNumber",
    type: "text",
    labelKey: "pt.fields.electoralNumber",
    helpKey: "pt.fields.electoralNumber.help",
    inputmode: "numeric",
    required: false,
    validators: [pluginReference("electoral-number")],
    reviewRole: "none",
    privacyClass: "identity",
    retention: "until-purge",
  },
  {
    id: "electoralLocation",
    type: "text",
    labelKey: "pt.fields.electoralLocation",
    helpKey: "pt.fields.electoralLocation.help",
    required: false,
    validators: [pluginReference("electoral-location")],
    area: { catalog: ELECTORAL_AREA_CATALOG, level: "parish" },
    reviewRole: "none",
    privacyClass: "identity",
    retention: "until-purge",
  },
  {
    id: "postalAddress",
    type: "postalAddress",
    labelKey: "pt.fields.postalAddress",
    helpKey: "pt.fields.postalAddress.help",
    required: false,
    validators: [pluginReference("postal-code"), pluginReference("address")],
    address: { parts: ADDRESS_PARTS.map((part) => part.id) },
    reviewRole: "none",
    privacyClass: "contact",
    retention: "until-purge",
  },
];

/** Fields pre-ticked for every new petition (both recommended by Lei 43/90 art. 6.º n.º 3). */
export const DEFAULT_FIELD_IDS = ["fullName", "identityDocument"] as const;
