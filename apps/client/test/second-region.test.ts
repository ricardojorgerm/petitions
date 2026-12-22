// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateRecord } from "@petitions/core";
import { templateRegion } from "@petitions/region-template";
import { browserRegion as templateBrowser } from "@petitions/region-template/browser";
import templatePackage from "../../../regions/_template/package.json" with { type: "json" };
import { openSignerRecord } from "../src/protocol/record.ts";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, retrieve, sign, openLog } from "@petitions/test-helpers/integration/actors";

describe("a synthetic second region signs end to end", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    const fields = templateRegion.registry.fieldCatalog().map((field) => ({ ...field }));
    harness = await createHarness(
      {
        site: {
          name: "Petitions (zz)",
          origin: "https://peticoes.test",
          rpId: "peticoes.test",
          region: "_template",
          locales: ["en"],
          defaultLocale: "en",
        },
        undertakingVersion: "zz-1",
      },
      {
        id: templateRegion.id,
        version: templateRegion.version,
        undertakingVersion: "zz-1",
        undertakingText: templateRegion.undertakings["zz-1"]!,
        registry: templateRegion.registry,
        fields,
      },
    );
  });
  afterAll(() => harness.close());

  it("publishes, signs with a Spanish DNI and opens the record", async () => {
    const author = await registerMember(harness);
    const signer = await registerMember(harness);
    await registerMember(harness); // anonymity floor is 3 in tests
    await openLog(harness); // logged, so the members count toward the floor
    const record = { fullName: "Lucía Pérez", identityDocument: { type: "dni", number: "12345678Z" } };
    expect(validateRecord(harness.region.fields, record, templateRegion.registry)).toEqual([]);
    expect(
      validateRecord(
        harness.region.fields,
        { ...record, identityDocument: { type: "dni", number: "12345678A" } },
        templateRegion.registry,
      )[0]?.errorKey,
    ).toBe("es.validation.dni");
    const petition = await publish(harness, author, {
      fields: { fullName: "Author", identityDocument: { type: "dni", number: "X1234567L" } },
    });
    expect((await sign(harness, signer, petition, record)).ok).toBe(true);
    const contents = await retrieve(harness, author, petition);
    const opened = await Promise.all(
      contents.submissions.map((row) =>
        openSignerRecord(petition.keys.privateKey, petition.versionHash, row.ciphertext),
      ),
    );
    expect(opened.map((item) => item.fields["fullName"]).sort()).toEqual(["Author", "Lucía Pérez"]);
    expect(petition.document.regionPack).toEqual({ id: "_template", version: "0.0.1" });
  });
});

describe("a second region's browser code", () => {
  it("is its own: its validators and normalisers, and no other pack's code", () => {
    // The build gives the browser a pack's browser.ts; the template's names its own plugins only.
    for (const field of templateRegion.registry.fieldCatalog()) {
      expect(field.normalizer?.id).toMatch(/^template\//);
      expect(templateBrowser.registry.normalizer(field.normalizer!)).toBeDefined();
    }
    expect(templateBrowser.registry.validator({ id: "es/dni", version: 1 })).toBeDefined();
    const name = templateRegion.registry.fieldCatalog().find((field) => field.reviewRole === "name")!;
    expect(templateBrowser.registry.normalizer(name.normalizer!)!.normalize("Pérez, Lucía")).toBe("lucia perez");
    expect(Object.keys(templatePackage.dependencies)).toEqual(["@petitions/core"]);
  });
});
