// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  sessionCookie,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("the delivery list's words are in the petition's language, whatever the author reads the site in", () => {
  let harness: TestHarness;
  let author: Member;
  let petition: PublishedPetition;

  /** The list's words as the author's page receives them, from a site offering `locales`, read in English. */
  const listWords = async (locales: string[]) => {
    const site = { ...harness.context.config.site, locales, defaultLocale: locales[0]! };
    const dependencies = await buildDependencies({
      config: { ...harness.context.config, site },
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    const app = createApp({ ...dependencies, context: harness.context });
    const response = await app.request(`/api/author/petitions/${petition.petitionId}/list-messages?lang=en`, {
      headers: { cookie: sessionCookie(dependencies, author) },
    });
    return (await response.json()) as { locale: string; messages: Record<string, string> };
  };

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    petition = await publish(harness, author, { slug: "lista-na-lingua" });
  });
  afterAll(() => harness.close());

  it("gives a Portuguese petition's list its Portuguese words, and none of the page's own", async () => {
    const words = await listWords(["pt-PT", "en"]);
    expect(words.locale).toBe("pt-PT");
    expect(words.messages).toMatchObject({ "delivery.cover.signatures": "Assinaturas", "delivery.number": "N.º" });
    expect(words.messages).not.toHaveProperty("delivery.cancel");
  });

  it("gives the list the site's default language for its words, dates and numbers once the site no longer offers the petition's", async () => {
    const words = await listWords(["en"]);
    expect(words.locale).toBe("en");
    expect(words.messages).toMatchObject({ "delivery.cover.signatures": "Signatures", "delivery.number": "No." });
  });
});
