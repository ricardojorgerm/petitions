// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Region pack template with two example validators (Spain DNI/NIE, Brazil CPF).
 * Copy this folder to start a new country; see README.md.
 */
import type { FieldDefinition } from "@petitions/core/field-model";
import { createFieldRegistry, type RegionPack } from "@petitions/core/region";
import { NORMALIZERS } from "./normalizers.ts";
import { VALIDATORS } from "./validators.ts";

export { browserRegion } from "./browser.ts";
export * from "./normalizers.ts";
export * from "./validators.ts";

const catalog: FieldDefinition[] = [
  {
    id: "fullName",
    type: "personName",
    labelKey: "template.fields.fullName",
    required: true,
    validators: [],
    normalizer: { id: "template/person-name", version: 1 },
    reviewRole: "name",
    privacyClass: "identity",
    retention: "until-purge",
  },
  {
    id: "identityDocument",
    type: "identityDocument",
    labelKey: "template.fields.identityDocument",
    required: true,
    validators: [],
    normalizer: { id: "template/document", version: 1 },
    reviewRole: "document",
    privacyClass: "identity",
    retention: "until-purge",
    documentTypes: [
      {
        id: "dni",
        labelKey: "template.documents.dni",
        shortLabelKey: "template.documents.dni.short",
        validators: [{ id: "es/dni", version: 1 }],
      },
    ],
  },
];

/** A synthetic second region, used by tests to prove nothing PT-specific is hard-coded. */
export const templateRegion: RegionPack = {
  id: "_template",
  version: "0.0.1",
  timeZone: "UTC",
  registry: createFieldRegistry(VALIDATORS, NORMALIZERS, catalog),
  defaultFieldIds: ["fullName", "identityDocument"],
  recipients: [{ id: "parliament", name: "The Parliament", form: "authority-petition" }],
  suggestedMilestones: [100, 1000],
  undertakings: {
    "zz-1": "I will use the data only to deliver the petition to the recipient.",
  },
  guidePath: "/ajuda/guia",
  guideFile: new URL("../guides/guide.md", import.meta.url),
  // The region's large webmail providers: an empty list caps each of them at a domain's daily share.
  defaultExemptDomains: ["mail.example"],
  officialPetitionLinks: [
    { label: { en: "The Parliament's petitions service" }, url: "https://parliament.example/petitions" },
  ],
};

// The server loads a pack by its folder and takes this export; its id must be the folder's name.
export { templateRegion as region };
