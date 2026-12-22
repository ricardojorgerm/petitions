// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import { parsePetitionDocument, createTranslator, validPetitionContact } from "@petitions/core";
import { computeVersionHash, randomBytes, signedPetitionDocument, toBase64Url } from "@petitions/crypto";
import { FIELD_CATALOG } from "@petitions/region-pt";
import { buildPetitionDocument, newPetitionKeyPair } from "../src/protocol/author.ts";
import { petitionView } from "@petitions/rendering";
it("binds the responsible author, reopening permission and optional non-reference translations", async () => {
  const keys = await newPetitionKeyPair();
  const input = {
    petitionId: crypto.randomUUID(),
    draft: {
      locale: "pt-PT",
      title: "Mais árvores",
      summary: "Mais sombra no bairro.",
      sections: [{ id: "one", title: "O pedido", body: "Plantar árvores." }],
      recipient: { name: "Câmara Municipal" },
      signerFields: [FIELD_CATALOG[0]!],
      adhesionDays: 0,
      authorDetails: { name: "Autora Exemplo", description: "Promotora", contact: "autora@example.test" },
      reopenAllowed: false,
    },
    petitionPublicKey: keys.publicKey,
    author: {
      accountId: toBase64Url(randomBytes(32)),
      credentialId: toBase64Url(randomBytes(20)),
      credentialPublicKey: randomBytes(77),
    },
    undertaking: { version: "pt-1", text: "Compromisso" },
    regionPack: { id: "pt", version: "1.0.0" },
  };
  const prepared = await buildPetitionDocument({
    ...input,
    draft: {
      ...input.draft,
      reopenAllowed: true,
      translations: {
        en: {
          title: "More trees",
          summary: "More shade.",
          sections: [{ id: "one", title: "Our request", body: "Plant trees." }],
        },
      },
    },
  });
  expect(parsePetitionDocument(prepared.document)).toEqual(prepared.document);
  expect(prepared.document.schema).toBe("petitions/petition-document/v2");
  const publicDocument = signedPetitionDocument(prepared.document);
  expect(JSON.stringify(publicDocument)).not.toContain(input.draft.authorDetails.contact);
  expect(await computeVersionHash(publicDocument)).toEqual(prepared.versionHash);
  expect(await validPetitionContact(prepared.document)).toBe(true);
  expect(await validPetitionContact(publicDocument)).toBe(false);
  expect(
    await validPetitionContact({
      ...prepared.document,
      contactOpening: { ...prepared.document.contactOpening!, contact: "different@example.test" },
    }),
  ).toBe(false);
  const parsed = parsePetitionDocument(prepared.document)!;
  for (const changed of [
    { ...parsed, authorDetails: { ...parsed.authorDetails!, name: "Outro nome" } },
    { ...parsed, reopenAllowed: false },
    { ...parsed, translations: {} },
  ])
    expect(await computeVersionHash(changed)).not.toEqual(prepared.versionHash);
  expect(parsePetitionDocument({ ...parsed, translations: { "pt-PT": parsed.translations["en"] } })).toBeUndefined();
  // Any canonical language tag may be a translation, beyond the site's own languages; others are refused.
  for (const language of ["uk", "pt-BR", "mwl"])
    expect(parsePetitionDocument({ ...parsed, translations: { [language]: parsed.translations["en"] } })).toBeDefined();
  for (const language of ["pt-br", "EN", "x!", "en_GB"])
    expect(
      parsePetitionDocument({ ...parsed, translations: { [language]: parsed.translations["en"] } }),
    ).toBeUndefined();
  expect(
    parsePetitionDocument({
      ...parsed,
      translations: {
        en: { ...parsed.translations["en"], sections: [{ id: "other", title: "Text", body: "Different structure" }] },
      },
    }),
  ).toBeUndefined();
  expect(parsePetitionDocument({ ...parsed, authorDetails: undefined })).toBeUndefined();
  expect(
    parsePetitionDocument({ ...parsed, authorDetails: { ...parsed.authorDetails, organisation: "X" } }),
  ).toBeUndefined();
  expect(parsePetitionDocument({ ...parsed, theme: "blue" })).toBeUndefined();
  const branded = {
    ...parsed,
    thankYou: "Obrigado.",
    translations: { en: { ...parsed.translations["en"]!, thankYou: "Thank you." } },
  };
  expect(parsePetitionDocument(branded)).toEqual(branded);
  const brandedHash = await computeVersionHash(branded);
  for (const changed of [
    { ...branded, thankYou: "Outro agradecimento" },
    { ...branded, translations: { en: { ...branded.translations.en, thankYou: "Changed thanks" } } },
  ])
    expect(await computeVersionHash(changed)).not.toEqual(brandedHash);
  const model = {
    document: parsed,
    slug: "trees",
    versionHashHex: "0".repeat(64),
    state: "open" as const,
    publishedOn: "2026-10-26",
    closesOn: "2026-12-01",
    closedOn: null,
    deliveredOn: null,
    adhesionEndsOn: null,
    signable: true,
    counts: { received: 1, downloads: 0 },
    reviewed: null,
    milestones: [],
    author: { displayName: "Changed account profile", handle: null, accountId: parsed.author.accountId },
    preview: false,
    textLocale: "en",
  };
  const page = petitionView(createTranslator("en", {}), model).value;
  expect(page).toContain("More trees");
  expect(page).toContain("Autora Exemplo");
  expect(page).not.toContain("Changed account profile");
  expect(page).not.toContain("autora@example.test");
  expect(page).toContain("/trees/autor");
});
