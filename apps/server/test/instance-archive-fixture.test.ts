// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The importer accepts the frozen format 4 archive and rejects the format 3 archive. */
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ArchiveManifest } from "@petitions/core/archive";
import { createTestDatabase, type TestDatabase } from "@petitions/adapter-postgres/testing";
import { portugal } from "@petitions/region-pt";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { createApp } from "../src/app.ts";
import { buildDependencies } from "../src/dependencies.ts";
import { exportInstance, importArchive, verifyDatabase } from "../src/archive/instance-archive.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "instance-archive-v4");
const VERSION_3 = join(import.meta.dirname, "fixtures", "instance-archive-v3");
/** The fixture's SERVER_SECRET: test-only, the same one instance-archive.test.ts uses. */
const SECRET = new Uint8Array(32).fill(42);
const SLUG = "mais-arvores";
const TITLE = "Mais árvores no bairro";
const SUMMARY = "Pedimos à junta que plante árvores nas ruas do bairro.";

const scratch = mkdtempSync(join(tmpdir(), "archive-fixture-"));
const databases: TestDatabase[] = [];
afterAll(async () => {
  try {
    for (const database of databases) await database.drop();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** A fresh, migrated database holding the fixture, imported from a copy so the committed files stay as they are. */
async function importFixture(name: string) {
  const target = await createTestDatabase();
  databases.push(target);
  const directory = join(scratch, name);
  cpSync(FIXTURE, directory, { recursive: true });
  const result = await importArchive(target.sql, directory, { secret: SECRET });
  return { target, result };
}

const fixtureManifest = () => JSON.parse(readFileSync(join(FIXTURE, "manifest.json"), "utf8")) as ArchiveManifest;

describe("the frozen version 4 sample archive", () => {
  it("imports into a fresh database, and instance:verify finds nothing", async () => {
    const { target, result } = await importFixture("verify");
    expect(fixtureManifest().version).toBe(4);
    expect(await verifyDatabase(target.sql)).toEqual([]);
    expect(result.notes).toEqual([]);
    // The archive's one removal is recorded in the database it was imported into.
    expect(await target.sql`select count(*)::int as removals from removals`).toEqual([{ removals: 1 }]);
  });

  it("holds as many records of each kind as its manifest says, read back from the imported database", async () => {
    const { target } = await importFixture("counts");
    const manifest = fixtureManifest();
    const again = await exportInstance(target.sql, join(scratch, "counts-export"), { secret: SECRET });
    expect(again.findings).toEqual([]);
    for (const [kind, entry] of Object.entries(manifest.records))
      expect([kind, again.manifest.records[kind as keyof ArchiveManifest["records"]]?.count]).toEqual([
        kind,
        entry.count,
      ]);
    expect(again.manifest.blobRevision).toBeGreaterThanOrEqual(manifest.blobRevision);
  });

  it("serves a petition whose stored columns were derived from its signed document", async () => {
    const { target } = await importFixture("render");
    const petition = (await target.storage.getPetitionBySlug(SLUG))!;
    expect(petition).toMatchObject({ title: TITLE, summary: SUMMARY, locale: "pt-PT", eligibleGroup: "members" });
    const app = createApp(
      await buildDependencies({
        config: testConfig(),
        region: portugal,
        storage: target.storage,
        serverSecret: SECRET,
        mailer: { send: async () => {} },
      }),
    );
    const page = await app.request(`/${SLUG}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(TITLE);
  });
});

describe("the version 3 sample archive", () => {
  it("is refused, by import and by recovery, as another version rather than a damaged archive", async () => {
    const target = await createTestDatabase();
    databases.push(target);
    const directory = join(scratch, "version-3");
    cpSync(VERSION_3, directory, { recursive: true });
    const options = { secret: SECRET };
    for (const recover of [false, true])
      await expect(importArchive(target.sql, directory, { ...options, recover })).rejects.toThrow(
        "format version 3 and this release reads only version 4",
      );
  });
});
