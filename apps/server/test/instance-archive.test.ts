// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Export and import of an instance (docs/instance-export-import.md): the format, coherence checks and refusals. */
import { testAssertion, testPasskey, type TestPasskeyAlgorithm } from "@petitions/test-helpers/passkeys";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect } from "@petitions/adapter-postgres";
import { createTestDatabase, dropMigratedSchema, type TestDatabase } from "@petitions/adapter-postgres/testing";
import { ARCHIVE_TABLES, unaccountedTables } from "@petitions/adapter-postgres";
import { ARCHIVE_KINDS, sealManifest, type ArchiveKind, type ArchiveManifest } from "@petitions/core/archive";
import {
  GENESIS_HASH,
  LABELS,
  canonicalize,
  authorContactCommitment,
  chainHash,
  computeVersionHash,
  PETITION_DOCUMENT_SCHEMA,
  publishChallenge,
  randomBytes,
  sha256,
  toBase64Url,
  toHex,
  utf8,
} from "@petitions/crypto";
import { groupRoot, identityCommitment } from "@petitions/crypto/semaphore-identity";
import { MAX_BLOBS_PER_ACCOUNT, MODERATION_EVIDENCE } from "@petitions/core";
import {
  ArchiveRefused,
  archiveRecordCount,
  exportInstance,
  importArchive,
  moduleStatus,
  verifyArchive,
  verifyDatabase,
} from "../src/archive/instance-archive.ts";
import type { ServerPlugin } from "../src/plugins.ts";
import { pluginRecordArchive } from "../src/archive/plugin-archive.ts";
import { createSecretBox } from "../src/security/secret-box.ts";

import { changeRecord } from "./archive-edits.ts";

const ORIGIN = "http://localhost:3000";
const secretA = new Uint8Array(32).fill(42); // Also opens the frozen, synthetic compatibility fixture.
const secretB = randomBytes(32);

let source: TestDatabase;
let archive: string;
const targets: TestDatabase[] = [];
const fresh = async () => {
  const database = await createTestDatabase();
  targets.push(database);
  return database;
};
/** Petition columns the archive leaves out: restore computes them from the signed document. */
const DERIVED_PETITION_FIELDS = [
  "title",
  "summary",
  "locale",
  "authorAccountId",
  "currentVersionHash",
  "petitionPublicKey",
  "eligibleGroup",
  "guestSignatures",
  "recipient",
  "reopenAllowed",
  "adhesionDays",
];
const archivedRecords = (directory: string, kind: ArchiveKind) =>
  gunzipSync(readFileSync(join(directory, "records", `${kind}.ndjson.gz`)))
    .toString()
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

interface Seeded {
  petitionId: string;
  versionHash: string;
}

/** Writes one coherent instance state through plain SQL (defaults apply, as in the real application). */
async function seed(
  database: TestDatabase,
  options: { badSignature?: boolean; passkey?: TestPasskeyAlgorithm } = {},
): Promise<Seeded> {
  const { sql } = database;
  const box = await createSecretBox(secretA);
  const day = "2026-11-01";
  const accountId = toBase64Url(randomBytes(32));
  const credentialId = toBase64Url(randomBytes(16));
  const passkey = await testPasskey(options.passkey ?? "EdDSA");
  const cose = passkey.coseKey;
  await sql`insert into accounts (id, created_day, user_handle) values (${accountId}, ${day}, ${randomBytes(16)})`;
  await sql`insert into credentials (id, account_id, public_key, prf_capable, created_day)
    values (${credentialId}, ${accountId}, ${cose}, true, ${day})`;
  await sql`insert into keyrings (account_id, encrypted_keyring, passkey_wraps, recovery_wrap, recovery_public_key, write_public_key, updated_day)
    values (${accountId}, ${randomBytes(64)}, ${JSON.stringify({ [credentialId]: "wrap" })}::text::jsonb, 'wrap', ${randomBytes(32)}, ${randomBytes(32)}, ${day})`;
  await sql`insert into vaults (account_id, blob_id, data, updated_day) values (${accountId}, 'main', ${randomBytes(40)}, ${day})`;

  await sql`update credentials set counter=7, counter_assertion=${randomBytes(32)}`;
  await sql`update keyrings set revision=8`;
  await sql`update vaults set revision=9`;
  await sql`select setval('blob_revisions', 24)`;
  await sql`insert into deleted_accounts(account_mac) values (${randomBytes(32)})`;
  await sql`update groups set opened_at='2025-03-19T00:00:00Z' where id='members'`;
  const petitionId = crypto.randomUUID();
  const authorCiphertext = randomBytes(48);
  const petitionPublicKey = randomBytes(32);
  const contact = { contact: "author@example.test", salt: toBase64Url(randomBytes(32)) };
  const document = {
    schema: PETITION_DOCUMENT_SCHEMA,
    petitionId,
    locale: "pt-PT",
    summary: "Resumo",
    sections: [{ id: "request", title: "Pedido", body: "Mais árvores" }],
    translations: {},
    recipient: { name: "Câmara" },
    eligibleGroup: "members",
    adhesionDays: 30,
    reopenAllowed: false,
    authorDetails: {
      name: "Autora",
      description: "",
      contactCommitment: toHex(await authorContactCommitment(contact.contact, contact.salt)),
    },
    contactOpening: contact,
    signerFields: [
      {
        id: "fullName",
        type: "personName",
        labelKey: "fields.fullName",
        required: true,
        validators: [],
        reviewRole: "name",
        privacyClass: "identity",
        retention: "until-purge",
      },
    ],
    regionPack: { id: "pt", version: "1.0.0" },
    title: "Mais árvores",
    petitionPublicKey: toBase64Url(petitionPublicKey),
    author: { accountId, credentialId, credentialPublicKey: toBase64Url(cose) },
    undertaking: { version: "pt-1", textHash: toHex(await sha256(utf8("undertaking"))) },
  };
  const versionHash = await computeVersionHash(document);
  const evidenceHashes = {
    undertakingHash: document.undertaking.textHash,
    authorCiphertextHash: toHex(await sha256(authorCiphertext)),
    authorStatementHash: toHex(await sha256(utf8("statement"))),
  };
  const real = await publishChallenge(
    versionHash,
    Uint8Array.from(Buffer.from(evidenceHashes.undertakingHash, "hex")),
    Uint8Array.from(Buffer.from(evidenceHashes.authorCiphertextHash, "hex")),
    Uint8Array.from(Buffer.from(evidenceHashes.authorStatementHash, "hex")),
  );
  // The assertion is made on ORIGIN (rp id "localhost"), as a publication from a local instance would be.
  const signer = options.badSignature ? await testPasskey(options.passkey ?? "EdDSA") : passkey;
  const assertion = await testAssertion(signer, real, ORIGIN);
  await sql`insert into petitions (id, slug, state, current_version_hash, author_account_id, petition_public_key,
      eligible_group, locale, title, summary, recipient, adhesion_days, closes_on, goals, privkey_wraps)
    values (${petitionId}, 'mais-arvores', 'open', ${versionHash}, ${accountId}, ${petitionPublicKey}, 'members', 'pt-PT',
      'Mais árvores', 'Resumo', 'Câmara', 30, '2026-12-01', '{"milestones":[]}'::jsonb, '[]'::jsonb)`;
  await sql`insert into petition_versions (petition_id, version_hash, document, publish_evidence, day)
    values (${petitionId}, ${versionHash}, ${canonicalize(document)}, ${JSON.stringify({ assertion, ...evidenceHashes })}, ${day})`;
  await sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
    values (${petitionId}, 1, ${day}, 'publish', '{}', ${JSON.stringify(assertion)})`;
  const actionId = crypto.randomUUID();
  await sql`insert into moderation_actions (id,petition_id,action,policy_version,actor,credential_id,evidence,revision,day)
    values (${actionId},${petitionId},'block','1','person',${credentialId},'{}',1,${day})`;
  // The action's public traces, as the moderation service writes them: its change, and its log entry below.
  const moderation = { action: "block", category: null };
  await sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
    values (${petitionId}, 2, ${day}, 'moderation', ${canonicalize(moderation)}, ${MODERATION_EVIDENCE})`;
  await sql`update petitions set signatures_blocked=true, moderation_revision=1 where id=${petitionId}`;
  await sql`insert into reports (id,petition_id,reason,details,day,status,closed_on,action_id)
    values (${crypto.randomUUID()},${petitionId},'spam','sample',${day},'closed',${day},${actionId})`;
  // Sealed signer records: opaque bytes; no identity anywhere.
  const ciphertext = randomBytes(80);
  await sql`insert into submissions (id, petition_id, version_hash, ciphertext, sealed_statement, submission_hash, received_day)
    values (${crypto.randomUUID()}, ${petitionId}, ${versionHash}, ${ciphertext}, ${randomBytes(40)}, ${randomBytes(32)}, ${day})`;
  const ciphertextHash = await sha256(ciphertext);
  await sql`insert into submissions_log (petition_id, seq, ciphertext_hash, entry_hash, day)
    values (${petitionId}, 1, ${ciphertextHash}, ${await chainHash(LABELS.submissionsLog, GENESIS_HASH, ciphertextHash)}, ${day})`;

  // Members and a root over them.
  const commitments = [1, 2, 3].map(() => identityCommitment(randomBytes(32)));
  for (const commitment of commitments)
    await sql`insert into identity_commitments (group_id, commitment, batch_no) values ('members', ${commitment}, 1)`;
  const ordered = [...commitments].sort();
  await sql`insert into group_roots (group_id, batch_no, root, size, slot_no, slot_minutes)
    values ('members', 1, ${groupRoot(ordered)}, 3, 1, 15)`;

  // An epoch's four keys, each sealed with the server secret.
  const spki = randomBytes(90);
  const added = { admission: randomBytes(90), guest: randomBytes(90), "guest-withdrawal": randomBytes(90) };
  const seal = (purpose: string) => box.seal(utf8(`${purpose}-private-key`), `${purpose}-key:epoch-1`);
  await sql`insert into ticket_keys (epoch_id, issue_from, issue_until, redeem_until, protocol)
    values ('epoch-1', '2026-11-01T00:00:00Z', '2026-11-08T00:00:00Z', '2026-12-08T00:00:00Z',
      '{"anonymityFloor":2,"slotMinutes":15,"ticketsPerDevicePerWeek":2,"ticketSlotsPerAccount":8,"ticketKeyBits":3072}'::jsonb)`;
  await sql`insert into ticket_epoch_keys (epoch_id, purpose, public_key_spki, private_key_sealed) values
    ('epoch-1', 'ticket', ${spki}, ${await box.seal(utf8("private-key"), "ticket-key:epoch-1")}),
    ('epoch-1', 'admission', ${added.admission}, ${await seal("admission")}),
    ('epoch-1', 'guest', ${added.guest}, ${await seal("guest")}),
    ('epoch-1', 'guest-withdrawal', ${added["guest-withdrawal"]}, ${await seal("guest-withdrawal")})`;
  await sql`insert into spent_tickets (ticket_hash, epoch_id) values (${randomBytes(32)}, 'epoch-1')`;

  // The transparency log, chained: the epoch's keys, then the publication.
  const window = {
    epochId: "epoch-1",
    issueFrom: "2026-11-01T00:00:00.000Z",
    issueUntil: "2026-11-08T00:00:00.000Z",
    redeemUntil: "2026-12-08T00:00:00.000Z",
  };
  const protocol = {
    anonymityFloor: 2,
    slotMinutes: 15,
    ticketsPerDevicePerWeek: 2,
    ticketSlotsPerAccount: 8,
    ticketKeyBits: 3072,
  };
  const entries = [
    {
      kind: "ticket-key",
      petitionId: null,
      payload: { ...window, publicKeyHash: toHex(await sha256(spki)), protocol },
    },
    ...(await Promise.all(
      Object.entries(added).map(async ([purpose, key]) => ({
        kind: `${purpose}-key`,
        petitionId: null,
        payload: { ...window, publicKeyHash: toHex(await sha256(key)) },
      })),
    )),
    {
      kind: "publish",
      petitionId,
      payload: {
        versionHash: toHex(versionHash),
        credentialPublicKey: document.author.credentialPublicKey,
        ...evidenceHashes,
        assertion,
      },
    },
    { kind: "moderation", petitionId, payload: moderation },
  ];
  let previous: Uint8Array = GENESIS_HASH;
  for (const [index, entry] of entries.entries()) {
    const payload = canonicalize({ kind: entry.kind, petitionId: entry.petitionId, day, data: entry.payload });
    const entryHash = await chainHash(LABELS.transparencyLog, previous, utf8(payload));
    await sql`insert into transparency_log (seq, day, kind, petition_id, payload, entry_hash)
      values (${index + 1}, ${day}, ${entry.kind}, ${entry.petitionId}, ${payload}, ${entryHash})`;
    previous = entryHash;
  }
  // State that must never travel.
  await sql`insert into challenges (challenge_hash, purpose, expires_at) values (${randomBytes(32)}, 'login', now() + interval '1 hour')`;
  await sql`insert into email_queue (id, send_after, sealed_message, expires_at)
    values (${crypto.randomUUID()}, now(), ${randomBytes(30)}, now() + interval '1 day')`;
  await sql`insert into shared_lists (file_id, petition_id, export_no, bytes, allowed_bytes, state, expires_on, author_link)
    values (${toBase64Url(randomBytes(16))}, ${petitionId}, 1, 1000, 2000, 'live', '2027-03-01', 'link')`;
  return { petitionId, versionHash: toHex(versionHash) };
}

beforeAll(async () => {
  source = await fresh();
  await seed(source);
  archive = mkdtempSync(join(tmpdir(), "archive-"));
});
afterAll(async () => {
  try {
    for (const database of targets) await database.drop();
  } finally {
    if (archive) rmSync(archive, { recursive: true, force: true });
  }
});

describe("export", () => {
  it("writes a manifest and one hashed file per record kind from the live snapshot", async () => {
    const result = await exportInstance(source.sql, join(archive, "a"), { secret: secretA });
    expect(result.findings).toEqual([]);
    expect(Object.keys(result.manifest.records)).toEqual(ARCHIVE_KINDS);
    expect(result.manifest.records.petition.count).toBe(1);
    expect(result.manifest.serverSecretFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(result.manifest.epochKeys.map(({ epochId }) => epochId)).toEqual(
      (await source.storage.listTicketKeys()).map(({ epochId }) => epochId).sort(),
    );
    expect(result.manifest.digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await verifyArchive(join(archive, "a"))).findings).toEqual([]);
  });

  it("leaves out what must not travel: counters, challenges, queued mail, shared lists, the secret", async () => {
    const files = readdirSync(join(archive, "a", "records")).join(" ");
    for (const name of ["challenges", "email_queue", "budgets", "ticket_issuance_cache", "shared_lists"])
      expect(files).not.toContain(name);
    const all = readdirSync(join(archive, "a", "records"))
      .map((file) => readFileSync(join(archive, "a", "records", file)).toString("latin1"))
      .join("");
    expect(all).not.toContain(toBase64Url(secretA));
    expect(readFileSync(join(archive, "a", "manifest.json"), "utf8")).not.toContain(toBase64Url(secretA));
  });

  it("makes every directory and file of the archive readable by its owner only", () => {
    const root = join(archive, "a");
    for (const path of [root, ...readdirSync(root, { recursive: true }).map((name) => join(root, String(name)))]) {
      const stats = statSync(path);
      expect([path, stats.mode & 0o777]).toEqual([path, stats.isDirectory() ? 0o700 : 0o600]);
    }
  });

  it("refuses to write an archive inside a git working tree, where it could be committed", async () => {
    const repository = join(archive, "repository");
    mkdirSync(join(repository, ".git"), { recursive: true });
    await expect(exportInstance(source.sql, join(repository, "backups", "archive"))).rejects.toThrow(
      /inside the git working tree .*repository.*write it outside the repository/,
    );
    expect(readdirSync(repository)).toEqual([".git"]);
  });

  it("refuses to write into a directory that already holds an archive", async () => {
    await expect(exportInstance(source.sql, join(archive, "a"))).rejects.toBeInstanceOf(ArchiveRefused);
  });

  it("lets only one of two exports to the same directory write there, and leaves it a whole archive", async () => {
    const target = join(archive, "together");
    const outcomes = await Promise.allSettled([
      exportInstance(source.sql, target, { secret: secretA }),
      exportInstance(source.sql, target, { secret: secretA }),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((outcome) => outcome.status === "rejected")!;
    expect(refused.reason).toBeInstanceOf(ArchiveRefused);
    expect((await verifyArchive(target)).findings).toEqual([]);
    // Nothing of the refused export is left beside it.
    expect(readdirSync(archive).filter((name) => name.includes("together"))).toEqual(["together"]);
  });

  it("exports into an existing empty directory in place, such as a volume's mount point", async () => {
    const target = join(archive, "mounted");
    mkdirSync(target);
    const result = await exportInstance(source.sql, target, { secret: secretA });
    expect(result.findings).toEqual([]);
    expect(readdirSync(target).sort()).toEqual(["manifest.json", "records"]);
    expect((await verifyArchive(target)).findings).toEqual([]);
    // Once it holds the archive, the directory is refused like any other that holds files.
    await expect(exportInstance(source.sql, target)).rejects.toThrow(/already holds files/);
  });

  it("lets only one of two exports into the same empty directory write there", async () => {
    const target = join(archive, "mounted-together");
    mkdirSync(target);
    const outcomes = await Promise.allSettled([
      exportInstance(source.sql, target, { secret: secretA }),
      exportInstance(source.sql, target, { secret: secretA }),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(outcomes.find((outcome) => outcome.status === "rejected")!.reason).toBeInstanceOf(ArchiveRefused);
    expect((await verifyArchive(target)).findings).toEqual([]);
    // Neither export's staging directory is left inside it.
    expect(readdirSync(target).sort()).toEqual(["manifest.json", "records"]);
  });

  it("names an interrupted in-place export instead of only refusing the directory", async () => {
    const target = join(archive, "interrupted");
    mkdirSync(join(target, ".partial-abc123"), { recursive: true });
    await expect(exportInstance(source.sql, target)).rejects.toThrow(
      /holds an export that is still running or was interrupted \(\.partial-abc123\)\. If no export is running, delete it/,
    );
  });

  it("restores a module's records whose column names are reserved words", async () => {
    const module: ServerPlugin = {
      id: "quoted",
      setup: () => ({}),
      archive: pluginRecordArchive(
        async (sql) => {
          await sql`create table if not exists quoted_notes (id text primary key, "order" text)`;
        },
        { note: { table: "quoted_notes", fields: ["id", "order"], order: ["id"] } },
        [],
      ),
    };
    const from = await fresh();
    await seed(from);
    await module.archive!.migrate(from.sql);
    await from.sql`insert into quoted_notes values ('first', 'kept')`;
    const directory = join(archive, "quoted");
    await exportInstance(from.sql, directory, { secret: secretA, plugins: [module] });
    const target = await fresh();
    await importArchive(target.sql, directory, { secret: secretA, plugins: [module], migrate: true });
    expect(await target.sql`select id, "order" from quoted_notes`).toEqual([{ id: "first", order: "kept" }]);
  });

  it("states the configured modules and finds data that no part of the archive carries", async () => {
    expect(moduleStatus([])).toBe("modules: none configured (SERVER_PLUGINS is empty)");
    const stray = await fresh();
    await seed(stray);
    expect((await exportInstance(stray.sql, join(archive, "covered"), { secret: secretA })).uncovered).toEqual([]);
    // A module's tables, while this command's SERVER_PLUGINS leaves the module out: empty, then holding rows.
    await stray.sql`create table stray_notes (id text primary key)`;
    await stray.sql`create table stray_counts (day text primary key)`;
    await stray.sql`insert into stray_notes values ('kept')`;
    const incomplete = await exportInstance(stray.sql, join(archive, "uncovered"), { secret: secretA });
    expect(incomplete.findings).toEqual([]);
    expect(incomplete.uncovered).toEqual(["stray_notes"]);
    expect(incomplete.manifest.problems).toEqual([{ scope: "table", part: "stray_notes", reason: expect.any(String) }]);
    expect(Object.keys(incomplete.manifest.raw!)).toEqual(["stray_notes"]);
    // A strict import refuses it and names both ways on; skipping the module's data imports the rest.
    const refused = importArchive((await fresh()).sql, join(archive, "uncovered"), { secret: secretA });
    await expect(refused).rejects.toThrow(/could not save everything.*--recover.*--skip-missing-plugins/);
    await expect(refused).rejects.toMatchObject({
      findings: [expect.stringMatching(/^table stray_notes: holds rows that no part of the archive carries/)],
    });
    const skipped = await importArchive((await fresh()).sql, join(archive, "uncovered"), {
      secret: secretA,
      skipMissingPlugins: true,
    });
    expect(skipped.notes).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Skipping table stray_notes: .*may become visible/)]),
    );
    // The module is configured but does not load: a problem, the core written, its tables copied raw.
    const unloaded = await exportInstance(stray.sql, join(archive, "unloaded"), {
      secret: secretA,
      unloaded: [{ url: "file:///modules/stray.ts", reason: "invalid server plugin export" }],
    });
    expect(unloaded.manifest.problems).toEqual([
      { scope: "module", part: "file:///modules/stray.ts", reason: "invalid server plugin export" },
      { scope: "table", part: "stray_notes", reason: expect.any(String) },
    ]);
    expect(unloaded.manifest.records.petition.count).toBe(1);
    expect(Object.keys(unloaded.manifest.raw!)).toEqual(["stray_notes"]);
    // The module, configured with its archive, declares its tables (records and transient ones alike).
    const module: ServerPlugin = {
      id: "stray",
      setup: () => ({}),
      archive: pluginRecordArchive(async () => {}, { note: { table: "stray_notes", fields: ["id"], order: ["id"] } }, [
        "stray_counts",
      ]),
    };
    expect(moduleStatus([module, { id: "bare", setup: () => ({}) }])).toBe(
      "modules: stray (archived), bare (not archived: no archive support, back up its data separately)",
    );
    await stray.sql`insert into stray_counts values ('2026-11-01')`;
    const covered = await exportInstance(stray.sql, join(archive, "uncovered-configured"), {
      secret: secretA,
      plugins: [module],
    });
    expect(covered.uncovered).toEqual([]);
    expect(covered.manifest.plugins["stray"]?.["note"]?.count).toBe(1);
  });

  it("leaves out a row it cannot read and goes on past a kind that fails, copying their tables raw", async () => {
    const damaged = await fresh();
    await seed(damaged);
    // A revision beyond JavaScript's safe integers, which the blob reader refuses to round.
    await damaged.sql`update vaults set revision = 9007199254740993`;
    // The removal reader expects a column named `day`.
    await damaged.sql`alter table removals rename column day to removed_day`;
    const directory = join(archive, "rows-left-out");
    const { manifest } = await exportInstance(damaged.sql, directory, { secret: secretA });
    expect(manifest.release).toBeUndefined();
    expect(manifest.problems).toEqual([
      {
        scope: "kind",
        part: "blob",
        reason: "archive integer exceeds supported precision: 9007199254740993",
        skipped: 1,
      },
      { scope: "kind", part: "removal", reason: 'column "day" does not exist', written: 0 },
    ]);
    expect(manifest.records.blob.count).toBe(0);
    expect(manifest.records.petition.count).toBe(1);
    expect(Object.keys(manifest.raw!).sort()).toEqual(["drafts", "removals", "vaults"]);
    expect(manifest.raw!["vaults"]!.columns).toContainEqual({ name: "revision", type: "bigint" });
    // Each raw file holds its table's rows as PostgreSQL writes them, measured as the manifest says.
    for (const [table, entry] of Object.entries(manifest.raw!)) {
      const file = readFileSync(join(directory, entry.file));
      expect(entry).toMatchObject({
        file: `raw/${table}.ndjson.gz`,
        bytes: file.length,
        sha256: createHash("sha256").update(file).digest("hex"),
      });
      const lines = gunzipSync(file).toString().split("\n").filter(Boolean);
      const rows = await damaged.sql<
        { row: string }[]
      >`select row_to_json(t)::text as row from ${damaged.sql(table)} t`;
      expect(lines.sort()).toEqual(rows.map(({ row }) => row).sort());
      expect(entry.count).toBe(lines.length);
    }
    expect(gunzipSync(readFileSync(join(directory, "raw", "vaults.ndjson.gz"))).toString()).toContain(
      '"revision":9007199254740993',
    );

    // An import without --recover refuses it and says why; --recover restores what it holds.
    const refused = importArchive((await fresh()).sql, directory, { secret: secretA });
    await expect(refused).rejects.toThrow(/could not save everything .*Import it with --recover/);
    await expect(refused).rejects.toMatchObject({
      findings: [
        "kind blob: archive integer exceeds supported precision: 9007199254740993 (1 rows left out)",
        'kind removal: column "day" does not exist (stopped after 0 records)',
      ],
    });
    const recovered = await importArchive((await fresh()).sql, directory, { secret: secretA, recover: true });
    expect(recovered.notes).toEqual(
      expect.arrayContaining([
        'The export could not save everything: kind removal: column "day" does not exist (stopped after 0 records)',
        expect.stringMatching(/^Not restored: (drafts|removals|vaults), .*raw copy/),
      ]),
    );
  });

  it("keeps the archive when a read after the records fails, and lists it as a problem", async () => {
    const late = await fresh();
    await seed(late);
    await late.sql`drop table scratch_shards cascade`;
    const directory = join(archive, "late-failure");
    const { manifest, findings } = await exportInstance(late.sql, directory, { secret: secretA });
    expect(manifest.problems).toEqual([
      { scope: "step", part: "scratch registry", reason: expect.stringContaining("scratch_shards") },
    ]);
    expect(manifest.migrations.length).toBeGreaterThan(0);
    expect(findings).toEqual([]);
    expect((await verifyArchive(directory)).findings).toEqual([]);
  });

  it("lists no migrations when it cannot read them, and --recover still restores the archive", async () => {
    const unread = await fresh();
    await seed(unread);
    await unread.sql`drop table schema_migrations`;
    const directory = join(archive, "migrations-unread");
    const { manifest } = await exportInstance(unread.sql, directory, { secret: secretA });
    expect(manifest.migrations).toEqual([]);
    expect(manifest.problems).toEqual([
      { scope: "step", part: "migrations", reason: expect.stringContaining("schema_migrations") },
    ]);
    await expect(importArchive((await fresh()).sql, directory, { secret: secretA })).rejects.toThrow(
      /could not save everything/,
    );
    const recovered = await importArchive((await fresh()).sql, directory, { secret: secretA, recover: true });
    expect(recovered.rows).toBe(archiveRecordCount(manifest));
  });

  it("says when main records a scratch node, whose acknowledged intake export cannot see", async () => {
    expect((await exportInstance(source.sql, join(archive, "no-scratch"), { secret: secretA })).scratchIntake).toBe(
      false,
    );
    const registered = await fresh();
    await seed(registered);
    await registered.sql`insert into scratch_shards (shard, owner, epoch) values (0, 'primary', 0)`;
    const result = await exportInstance(registered.sql, join(archive, "with-scratch"), { secret: secretA });
    expect(result.findings).toEqual([]);
    expect(result.scratchIntake).toBe(true);
  });

  it("counts an epoch whose key announcements still wait for their slot to close, each queued once", async () => {
    const early = await fresh();
    await seed(early);
    // A second epoch, made a moment ago: its keys are in the table, their announcements in the queue.
    const keys = {
      ticket: randomBytes(90),
      admission: randomBytes(90),
      guest: randomBytes(90),
      "guest-withdrawal": randomBytes(90),
    };
    // Restored without its private keys: destroyed.
    await early.sql`insert into ticket_keys (epoch_id, issue_from, issue_until, redeem_until, protocol, destroyed)
      values ('epoch-2', '2026-11-08T00:00:00Z', '2026-11-15T00:00:00Z', '2026-12-15T00:00:00Z',
        '{"anonymityFloor":2,"slotMinutes":15,"ticketsPerDevicePerWeek":2,"ticketSlotsPerAccount":8,"ticketKeyBits":3072}'::jsonb, true)`;
    for (const [purpose, key] of Object.entries(keys))
      await early.sql`insert into ticket_epoch_keys (epoch_id, purpose, public_key_spki)
        values ('epoch-2', ${purpose}, ${key})`;
    const announce = async (purpose: keyof typeof keys) => {
      const kind = `${purpose}-key`;
      const payload = canonicalize({
        kind,
        petitionId: null,
        day: "2026-11-08",
        data: {
          epochId: "epoch-2",
          issueFrom: "2026-11-08T00:00:00.000Z",
          issueUntil: "2026-11-15T00:00:00.000Z",
          redeemUntil: "2026-12-15T00:00:00.000Z",
          publicKeyHash: toHex(await sha256(keys[purpose])),
          ...(purpose === "ticket" && {
            protocol: {
              anonymityFloor: 2,
              slotMinutes: 15,
              ticketsPerDevicePerWeek: 2,
              ticketSlotsPerAccount: 8,
              ticketKeyBits: 3072,
            },
          }),
        },
      });
      await early.sql`insert into transparency_queue (slot_no, slot_minutes, day, kind, petition_id, payload)
        values (1, 15, '2026-11-08', ${kind}, null, ${payload})`;
    };
    for (const purpose of Object.keys(keys) as (keyof typeof keys)[]) await announce(purpose);
    expect((await exportInstance(early.sql, join(archive, "queued"), { secret: secretA })).findings).toEqual([]);
    await announce("guest");
    expect(
      (await exportInstance(early.sql, join(archive, "queued-twice"), { secret: secretA })).findings.join("\n"),
    ).toContain("guest-key:epoch-2 is announced more than once");
    // A queued entry filed as one kind whose payload says another is damage, never a row to pass over.
    await early.sql`insert into transparency_queue (slot_no, slot_minutes, day, kind, petition_id, payload)
      values (1, 15, '2026-11-08', 'admission-key', null, ${canonicalize({ kind: "guest-key", petitionId: null, day: "2026-11-08", data: {} })})`;
    expect(
      (await exportInstance(early.sql, join(archive, "queued-mismatch"), { secret: secretA })).findings.join("\n"),
    ).toContain("queued admission-key entry disagrees with its payload");
  });

  it("finds a document that names another key for a passkey the author still has, and accepts a removed passkey", async () => {
    const swapped = await fresh();
    await seed(swapped);
    await swapped.sql`update credentials set public_key = ${randomBytes(77)}`;
    const result = await exportInstance(swapped.sql, join(archive, "swapped-key"), { secret: secretA });
    expect(result.findings.join("\n")).toContain("the document names another key for the author's passkey");

    // A passkey removed after publishing is not evidence of anything: the signature still stands on its own.
    const removed = await fresh();
    await seed(removed);
    await removed.sql`update keyrings set passkey_wraps = '{}'::jsonb`;
    await removed.sql`delete from credentials`;
    expect((await exportInstance(removed.sql, join(archive, "removed-key"), { secret: secretA })).findings).toEqual([]);
  });

  it("checks the publication signature of an author whose passkey is ML-DSA or ES384", async () => {
    for (const passkey of ["ML-DSA-65", "ES384"] as const) {
      for (const badSignature of [false, true]) {
        const source = await fresh();
        await seed(source, { passkey, badSignature });
        const result = await exportInstance(source.sql, join(archive, `${passkey}-${badSignature}`), {
          secret: secretA,
        });
        expect(result.findings.join("\n").includes("publication signature does not verify")).toBe(badSignature);
      }
    }
  });
});

describe("import", () => {
  it("recreates every row, byte for byte, in an empty instance that never sees the old domain", async () => {
    const target = await fresh();
    const lines: string[] = [];
    const result = await importArchive(target.sql, join(archive, "a"), {
      secret: secretA,
      log: (line) => lines.push(line),
    });
    expect(result.rows).toBeGreaterThan(10);
    // The same secret: none of a changed secret's consequences are announced.
    expect(lines.join("\n")).not.toMatch(/SERVER_SECRET|tombstone|receipt|Sessions/);
    // The petition record carries the document, never the columns computed from it.
    for (const field of DERIVED_PETITION_FIELDS)
      expect(archivedRecords(join(archive, "a"), "petition")[0]).not.toHaveProperty(field);
    expect(await verifyDatabase(target.sql)).toEqual([]);
    for (const table of ARCHIVE_TABLES) {
      const dump = async (database: TestDatabase) =>
        database.sql.unsafe(
          `select to_jsonb(t) - '${table === "identity_commitments" ? "id" : "search"}' as r from "${table}" t order by r`,
        );
      expect(await dump(target)).toEqual(await dump(source));
    }
    expect(result.notes).toEqual([]);
    // The source's non-default facts arrived as such (the dump above would also pass on two defaults).
    expect(
      await target.sql`select (select revision::int from keyrings) as keyring, (select revision::int from vaults) as vault,
        (select counter_assertion is not null from credentials) as assertion,
        (select action_id = (select id from moderation_actions) from reports) as linked,
        (select opened_at from groups where id = 'members') as opened`,
    ).toEqual([{ keyring: 8, vault: 9, assertion: true, linked: true, opened: new Date("2025-03-19T00:00:00Z") }]);
    const [account] = await target.sql<{ id: string }[]>`select id from accounts`;
    expect(
      await target.storage.putBlob("vault", account!.id, "after-restore", randomBytes(20), "2026-11-02", null),
    ).toBeGreaterThan(24);
    // The assertion still names the origin it was made on; nothing was rewritten for the new instance.
    const [version] = await target.sql<{ publishEvidence: string }[]>`select publish_evidence from petition_versions`;
    const evidence = JSON.parse(version!.publishEvidence) as { assertion: { clientDataJSON: string } };
    expect(Buffer.from(evidence.assertion.clientDataJSON, "base64url").toString()).toContain(ORIGIN);
  });

  it("refuses a target that already holds data, and --replace empties it on purpose", async () => {
    const target = await fresh();
    await importArchive(target.sql, join(archive, "a"), { secret: secretA });
    await expect(importArchive(target.sql, join(archive, "a"), { secret: secretA })).rejects.toThrow(
      /already holds data/,
    );
    // What described the rows being replaced goes with them: a published copy, its cutoff, queued mail.
    await target.sql`update publication_state set cutoff = '2026-11-01T00:00:00Z', intake_replay_floor = null`;
    await target.sql`insert into ${target.published("groups")} select * from groups`;
    await target.sql`insert into email_queue (id, send_after, sealed_message, expires_at)
      values (${crypto.randomUUID()}, now(), '\\x00', now() + interval '1 day')`;
    await target.sql`insert into attestation_statements (id, plugin_id, statement, day)
      values (${crypto.randomUUID()}, 'replaced', '\\x00', '2026-11-01')`;
    await target.sql`insert into shared_lists (file_id, petition_id, export_no, allowed_bytes, expires_on)
      select ${toBase64Url(randomBytes(16))}, id, 1, 1000, '2027-03-01' from petitions limit 1`;
    // A module's table that refers to the accounts being replaced is emptied with them.
    const module: ServerPlugin = {
      id: "replaced",
      setup: () => ({}),
      archive: pluginRecordArchive(
        async (sql) => {
          await sql`create table if not exists replaced_notes (id text primary key, account_id text references accounts (id))`;
        },
        { note: { table: "replaced_notes", fields: ["id", "accountId"], order: ["id"] } },
        [],
      ),
    };
    await module.archive!.migrate(target.sql);
    await target.sql`insert into replaced_notes select 'note', id from accounts limit 1`;
    // An old operation key must not read as reserved once the budgets it pairs with are emptied.
    await target.sql`insert into scratch_migration_places (operation_key, day) values ('old-operation', '2026-12-01')`;
    const again = await importArchive(target.sql, join(archive, "a"), {
      secret: secretA,
      replace: true,
      plugins: [module],
    });
    expect(again.rows).toBeGreaterThan(10);
    expect(await target.sql`select 1 from replaced_notes`).toHaveLength(0);
    expect(await target.sql`select 1 from attestation_statements`).toHaveLength(0);
    expect(await target.sql`select 1 from shared_lists`).toHaveLength(0);
    expect(await target.sql`select 1 from scratch_migration_places`).toHaveLength(0);
    expect(await verifyDatabase(target.sql)).toEqual([]);
    expect(await target.sql`select cutoff, slot_minutes from publication_state`).toEqual([
      { cutoff: new Date(0), slotMinutes: 15 },
    ]);
    expect((await target.sql`select count(*)::int as n from email_queue`)[0]!["n"]).toBe(0);
    expect((await target.sql`select count(*)::int as n from ${target.published("groups")}`)[0]!["n"]).toBe(0);
  });

  it("refuses an incoherent archive before touching the target", async () => {
    const target = await fresh();
    await expect(importArchive(target.sql, join(archive, "ML-DSA-65-true"), { secret: secretA })).rejects.toThrow(
      /not coherent/,
    );
    expect((await target.sql`select count(*)::int as n from petitions`)[0]!["n"]).toBe(0);
  });

  it("migrates the target only once the archive has verified and nothing else can refuse it", async () => {
    const schema = `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = process.env["TEST_DATABASE_URL"] ?? "postgres://petitions:petitions@localhost:5432/petitions_test";
    const admin = connect(url, { max: 1 });
    await admin.unsafe(`create schema ${schema}`);
    const bare = connect(url, { max: 2, schema });
    try {
      const tables = async () =>
        (await bare`select count(*)::int as n from information_schema.tables where table_schema = ${schema}`)[0]!["n"];
      await expect(
        importArchive(bare, join(archive, "ML-DSA-65-true"), { secret: secretA, migrate: true }),
      ).rejects.toThrow(/not coherent/);
      expect(await tables()).toBe(0);
      // Nor once it has verified but this instance's secret is the wrong one: a refusal changes nothing.
      await expect(importArchive(bare, join(archive, "a"), { secret: secretB, migrate: true })).rejects.toThrow(
        /SERVER_SECRET is not the one the archive was exported under/,
      );
      expect(await tables()).toBe(0);
      const result = await importArchive(bare, join(archive, "a"), { secret: secretA, migrate: true });
      expect(result.rows).toBeGreaterThan(10);
      expect(await verifyDatabase(bare)).toEqual([]);
    } finally {
      await bare.end();
      await dropMigratedSchema(admin, schema);
      await admin.end();
    }
  });

  it("refuses a tampered file, a changed manifest, a missing file and a different format version", async () => {
    const copy = async (name: string) => {
      const path = join(archive, name);
      await exportInstance(source.sql, path, { secret: secretA });
      return path;
    };
    const target = await fresh();

    const tampered = await copy("tampered");
    const file = join(tampered, "records", "submission.ndjson.gz");
    const bytes = readFileSync(file);
    bytes[bytes.length - 12] = ~bytes[bytes.length - 12]!;
    writeFileSync(file, bytes);
    await expect(importArchive(target.sql, tampered, { secret: secretA })).rejects.toBeInstanceOf(ArchiveRefused);

    const missing = await copy("missing");
    unlinkSync(join(missing, "records", "account.ndjson.gz"));
    await expect(importArchive(target.sql, missing, { secret: secretA })).rejects.toBeInstanceOf(ArchiveRefused);

    const truncated = await copy("truncated");
    const truncatedFile = join(truncated, "records", "account.ndjson.gz");
    writeFileSync(truncatedFile, readFileSync(truncatedFile).subarray(0, 8));
    await expect(importArchive(target.sql, truncated, { secret: secretA })).rejects.toBeInstanceOf(ArchiveRefused);

    const wrongBytes = await copy("wrong-bytes");
    const wrongManifest = JSON.parse(readFileSync(join(wrongBytes, "manifest.json"), "utf8"));
    const { digest: _digest, ...wrongBody } = wrongManifest;
    wrongBody.records.account.bytes++;
    writeFileSync(join(wrongBytes, "manifest.json"), JSON.stringify(await sealManifest(wrongBody)));
    await expect(importArchive(target.sql, wrongBytes, { secret: secretA })).rejects.toThrow(/bytes/);

    const edited = await copy("edited");
    const manifest = JSON.parse(readFileSync(join(edited, "manifest.json"), "utf8")) as {
      records: Record<string, { count: number }>;
    };
    manifest.records["petition"]!.count = 2;
    writeFileSync(join(edited, "manifest.json"), JSON.stringify(manifest));
    await expect(importArchive(target.sql, edited, { secret: secretA })).rejects.toThrow(/manifest/);

    const versioned = await copy("versioned");
    const parsed = JSON.parse(readFileSync(join(versioned, "manifest.json"), "utf8")) as { version: number };
    parsed.version = 99;
    writeFileSync(join(versioned, "manifest.json"), JSON.stringify(parsed));
    await expect(importArchive(target.sql, versioned, { secret: secretA })).rejects.toThrow(
      /format version 99 and this release reads only/,
    );

    await expect(importArchive(target.sql, join(archive, "nowhere"), { secret: secretA })).rejects.toThrow(
      /no readable manifest/,
    );
    expect((await target.sql`select count(*)::int as n from accounts`)[0]!["n"]).toBe(0);
  });

  it("refuses a different server secret unless the old one is given, then re-seals the ticket key", async () => {
    // The consequences are printed before anything is written: here the write then fails, and they stand.
    const strict = await fresh();
    await strict.sql.unsafe(`alter table petitions add constraint no_slug check (slug <> 'mais-arvores')`);
    const printed: string[] = [];
    await expect(
      importArchive(strict.sql, join(archive, "a"), {
        secret: secretB,
        oldSecret: secretA,
        log: (line) => printed.push(line),
      }),
    ).rejects.toThrow();
    for (const effect of [
      /re-sealed/,
      /tombstones will be dropped/,
      /Guest receipts/,
      /Sessions will end.*email links/,
    ])
      expect(printed.join("\n")).toMatch(effect);
    expect(await strict.sql`select 1 from accounts`).toHaveLength(0);

    const target = await fresh();
    await expect(importArchive(target.sql, join(archive, "a"), { secret: secretB })).rejects.toThrow(/SERVER_SECRET/);
    await expect(
      importArchive(target.sql, join(archive, "a"), { secret: secretB, oldSecret: randomBytes(32) }),
    ).rejects.toThrow(/not the one the archive was exported under/);
    const result = await importArchive(target.sql, join(archive, "a"), { secret: secretB, oldSecret: secretA });
    for (const effect of ["re-seal", "tombstone", "guest", "session", "email"])
      expect(result.notes.join(" ").toLowerCase()).toContain(effect);
    expect(await target.sql`select 1 from deleted_accounts`).toHaveLength(0);
    const [key] = await target.sql<{ privateKeySealed: Uint8Array }[]>`select private_key_sealed from ticket_epoch_keys
      where purpose = 'ticket'`;
    const opened = await (await createSecretBox(secretB)).open(key!.privateKeySealed, "ticket-key:epoch-1");
    expect(Buffer.from(opened).toString()).toBe("private-key");
  });

  it("opens the ticket keys instead when the archive was exported without a secret to fingerprint", async () => {
    const unsigned = join(archive, "no-fingerprint");
    expect((await exportInstance(source.sql, unsigned, {})).manifest.serverSecretFingerprint).toBeNull();
    const target = await fresh();
    await expect(importArchive(target.sql, unsigned, { secret: secretB })).rejects.toThrow(/does not open/);
    expect((await target.sql`select count(*)::int as n from ticket_keys`)[0]!["n"]).toBe(0);
    expect((await importArchive(target.sql, unsigned, { secret: secretA })).rows).toBeGreaterThan(0);
    // The old secret given opens them, and they are sealed again under this instance's.
    const moved = await fresh();
    const result = await importArchive(moved.sql, unsigned, { secret: secretB, oldSecret: secretA });
    expect(result.notes.join(" ")).toMatch(/re-sealed/);
    const [key] = await moved.sql<{ privateKeySealed: Uint8Array }[]>`select private_key_sealed from ticket_epoch_keys
      where purpose = 'ticket'`;
    const opened = await (await createSecretBox(secretB)).open(key!.privateKeySealed, "ticket-key:epoch-1");
    expect(Buffer.from(opened).toString()).toBe("private-key");
  });
});

it("accepts a later migration and lets PostgreSQL supply new column defaults", async () => {
  const target = await fresh();
  await target.sql`alter table accounts add column storage_tier text not null default 'standard'`;
  await target.sql`insert into schema_migrations(name) values ('999_local_change.sql')`;
  await importArchive(target.sql, join(archive, "a"), { secret: secretA, migrate: true });
  expect(await target.sql`select storage_tier from accounts`).toEqual([{ storageTier: "standard" }]);
});

it("classifies every migrated application table", async () => {
  expect(await unaccountedTables(source.sql)).toEqual([]);
});

it("finds a manifest copy of the epochs' public keys that disagrees with the ticketEpoch records", async () => {
  const path = join(archive, "changed-epoch-keys");
  cpSync(join(archive, "a"), path, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as ArchiveManifest;
  const [first, ...rest] = manifest.epochKeys;
  const { digest: _digest, ...body } = manifest;
  const findings = async (epochKeys: ArchiveManifest["epochKeys"]) => {
    writeFileSync(join(path, "manifest.json"), JSON.stringify(await sealManifest({ ...body, epochKeys })));
    return (await verifyArchive(path)).findings;
  };
  expect(await findings(rest)).toEqual([
    `ticketEpoch: the manifest's copy of epoch ${first!.epochId}'s public keys is missing`,
  ]);
  expect(
    await findings([{ ...first!, publicKeys: { ...first!.publicKeys, guest: first!.publicKeys.admission } }, ...rest]),
  ).toEqual([`ticketEpoch: the manifest's copy of epoch ${first!.epochId}'s public keys differs from its record`]);
});

it.each([
  ["groupChange", "root", "1234"],
  ["log", "entryHash", toBase64Url(new Uint8Array(32))],
  ["signatureLog", "entryHash", toBase64Url(new Uint8Array(32))],
  ["moderationAction", "revision", 9],
] as const)("refuses a re-hashed %s record with inconsistent %s", async (kind, field, value) => {
  const target = await fresh();
  const path = join(archive, "changed-" + kind);
  cpSync(join(archive, "a"), path, { recursive: true });
  await changeRecord(path, kind, 0, (record) => {
    record[field] = value;
  });
  await expect(importArchive(target.sql, path, { secret: secretA })).rejects.toThrow();
  expect(await target.sql`select 1 from accounts`).toEqual([]);
});

it("restores purged submissions as NULL and derives a live petition's searchable fields", async () => {
  const purged = await fresh();
  const { petitionId } = await seed(purged);
  await purged.storage.purgePetitionData(petitionId);
  await purged.sql`update petitions set state='purged',purged_on='2026-11-24' where id=${petitionId}`;
  const directory = join(archive, "purged");
  await exportInstance(purged.sql, directory, { secret: secretA });
  const [petition] = archivedRecords(directory, "petition");
  for (const field of DERIVED_PETITION_FIELDS) expect(petition).not.toHaveProperty(field);
  const target = await fresh();
  await importArchive(target.sql, directory, { secret: secretA });
  expect(await target.sql`select title, signatures_blocked from petitions`).toEqual([
    { title: "Mais árvores", signaturesBlocked: true },
  ]);
  expect(await target.sql`select ciphertext, sealed_statement from submissions`).toEqual([
    { ciphertext: null, sealedStatement: null },
  ]);
});

it("recovers independent records from a damaged file only on explicit request into an empty database", async () => {
  const directory = join(archive, "damaged-blob");
  cpSync(join(archive, "a"), directory, { recursive: true });
  unlinkSync(join(directory, "records/blob.ndjson.gz"));
  const target = await fresh();
  await expect(importArchive(target.sql, directory, { secret: secretA })).rejects.toThrow();
  await expect(importArchive(target.sql, directory, { secret: secretA, recover: true, replace: true })).rejects.toThrow(
    /empty target/,
  );
  const result = await importArchive(target.sql, directory, { secret: secretA, recover: true });
  expect(result.notes.join(" ")).toMatch(/blob/);
  expect(await target.sql`select 1 from vaults`).toHaveLength(0);
  expect(await target.sql`select 1 from petitions`).toHaveLength(1);
  expect(await verifyDatabase(target.sql)).toEqual([]);
  await expect(importArchive(target.sql, directory, { secret: secretA, recover: true })).rejects.toThrow(
    /already holds data/,
  );
});

it("keeps a petition out of recovery when its moderation history cannot be verified", async () => {
  const directory = join(archive, "damaged-moderation");
  cpSync(join(archive, "a"), directory, { recursive: true });
  await changeRecord(directory, "moderationAction", 0, (record) => {
    record.revision = 100;
  });
  const target = await fresh();
  const result = await importArchive(target.sql, directory, { secret: secretA, recover: true });
  expect(result.notes.join(" ")).toMatch(/moderationAction/);
  expect(await target.sql`select 1 from petitions`).toHaveLength(0);
  expect(await target.sql`select 1 from accounts`).toHaveLength(1);
  expect(await verifyDatabase(target.sql)).toEqual([]);
});

/** The seeded petition removed as the moderation service removes it, with the action's change and queued entry. */
async function seedRemoved(database: TestDatabase) {
  const { petitionId } = await seed(database);
  const removalId = crypto.randomUUID();
  const [credential] = await database.sql<{ id: string }[]>`select id from credentials`;
  await database.sql`insert into moderation_actions (id,petition_id,action,policy_version,actor,credential_id,evidence,revision,day)
    values (${removalId},${petitionId},'remove','1','person',${credential!.id},'{}',2,'2026-11-03')`;
  const content = { action: "remove", category: null };
  await database.sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
    values (${petitionId}, 3, '2026-11-03', 'moderation', ${canonicalize(content)}, ${MODERATION_EVIDENCE})`;
  await database.sql`insert into transparency_queue (slot_no, slot_minutes, day, kind, petition_id, payload)
    values (1, 15, '2026-11-03', 'moderation', ${petitionId},
      ${canonicalize({ kind: "moderation", petitionId, day: "2026-11-03", data: content })})`;
  await database.storage.insertRemoval(petitionId, removalId, "2026-11-03");
  await database.storage.erasePetition(petitionId, removalId);
  await database.sql`update petitions set removed_on='2026-11-03', moderation_revision=2 where id=${petitionId}`;
  return { petitionId, removalId };
}

it("restores a removal into the database with the archive that records it, and none from a refused archive", async () => {
  const removed = await fresh();
  const { removalId } = await seedRemoved(removed);
  const directory = join(archive, "removed");
  expect((await exportInstance(removed.sql, directory, { secret: secretA })).findings).toEqual([]);

  const refused = join(archive, "removed-refused");
  cpSync(directory, refused, { recursive: true });
  await changeRecord(refused, "log", 0, (record) => {
    record.entryHash = toBase64Url(new Uint8Array(32));
  });
  const target = await fresh();
  const removals = () => target.sql`select removal_id from removals`;
  await expect(importArchive(target.sql, refused, { secret: secretA })).rejects.toThrow(/not coherent/);
  expect(await removals()).toEqual([]);
  await importArchive(target.sql, directory, { secret: secretA });
  expect(await removals()).toEqual([{ removalId }]);
});

it("holds a removed petition to its logged publication and to the redaction its removal made", async () => {
  const removed = await fresh();
  const { petitionId } = await seedRemoved(removed);
  const findings = async (name: string) =>
    (await exportInstance(removed.sql, join(archive, `removed-${name}`), { secret: secretA })).findings.join("\n");

  const [change] = await removed.sql<{ content: string }[]>`select content from petition_changes where seq = 1`;
  await removed.sql`update petition_changes set content = '{"closesOn":"2026-12-01"}' where seq = 1`;
  expect(await findings("unredacted")).toContain("keeps content its removal redacts");
  await removed.sql`update petition_changes set content = ${change!.content} where seq = 1`;

  // The erased projection, edited in a re-sealed archive: its publish entry still names the signed version
  // and the passkey of the account that signed it.
  const other = toBase64Url(randomBytes(32));
  await removed.sql`insert into accounts (id, created_day, user_handle) values (${other}, '2026-11-01', ${randomBytes(16)})`;
  const sound = join(archive, "removed-sound");
  expect((await exportInstance(removed.sql, sound, { secret: secretA })).findings).toEqual([]);
  const edited = async (name: string, change: (erased: Record<string, unknown>) => void) => {
    const path = join(archive, `removed-${name}`);
    cpSync(sound, path, { recursive: true });
    await changeRecord(path, "petition", 0, (record) => change(record["erased"] as Record<string, unknown>));
    return (await verifyArchive(path)).findings.join("\n");
  };
  const otherVersion = await edited("other-version", (erased) => {
    erased["currentVersionHash"] = toBase64Url(randomBytes(32));
  });
  expect(otherVersion).toContain(`petition: the logged publication names another version`);
  expect(otherVersion).toContain("publication signature does not verify");
  expect(
    await edited("other-author", (erased) => {
      erased["authorAccountId"] = other;
    }),
  ).toContain("signed with another account's passkey");
  expect(petitionId).toBeTruthy();
});

it("holds every moderation action to its public change and transparency entry", async () => {
  const hidden = await fresh();
  const { petitionId } = await seed(hidden);
  const findings = async (name: string) =>
    (await exportInstance(hidden.sql, join(archive, `moderation-${name}`), { secret: secretA })).findings.join("\n");
  // Dropping the change alone leaves the action without its trace in the petition's history.
  const [change] = await hidden.sql<Record<string, unknown>[]>`select * from petition_changes where seq = 2`;
  await hidden.sql`delete from petition_changes where seq = 2`;
  expect(await findings("no-change")).toContain("differs from its change in the petition's history");
  await hidden.sql`insert into petition_changes ${hidden.sql(change!)}`;

  // Dropping the block with its change, as a crafted archive would to lift it: its pinned log entry remains.
  await hidden.sql`delete from reports`;
  await hidden.sql`delete from moderation_actions`;
  await hidden.sql`delete from petition_changes where seq = 2`;
  await hidden.sql`update petitions set signatures_blocked = false, moderation_revision = 0 where id = ${petitionId}`;
  expect(await findings("lifted")).toContain(`petition ${petitionId} has logged moderation without actions`);
});

it("refuses a document stored in any form but the canonical one its version hash covers", async () => {
  const directory = join(archive, "spaced-document");
  cpSync(join(archive, "a"), directory, { recursive: true });
  await changeRecord(directory, "petition", 0, (record) => {
    const version = record["version"] as { document: string };
    version.document = JSON.stringify(JSON.parse(version.document), null, 2);
  });
  expect((await verifyArchive(directory)).findings.join("\n")).toContain("a document is not stored in canonical form");
});

it("carries resume tokens cleared by expiry on a live petition, and refuses half of one", async () => {
  const expired = await fresh();
  const { petitionId } = await seed(expired);
  const retrieval = (exportNo: number, resumeExpires: Date) =>
    expired.storage.insertRetrieval({
      petitionId,
      exportNo,
      kind: "full",
      submissionCount: 1,
      noticeCount: 0,
      comparisonCount: 0,
      authorAssertion: "{}",
      resumeTokenHash: randomBytes(32),
      resumeExpires,
      day: "2026-11-02",
    });
  await retrieval(1, new Date("2026-11-02T00:00:00Z"));
  await retrieval(2, new Date(Date.now() + 3_600_000));
  await expired.storage.purgeExpired(new Date(), "2026-11-01");
  const directory = join(archive, "expired-resume");
  expect((await exportInstance(expired.sql, directory, { secret: secretA })).findings).toEqual([]);
  const target = await fresh();
  await importArchive(target.sql, directory, { secret: secretA });
  const dump = (database: TestDatabase) =>
    database.sql`select export_no, resume_token_hash, resume_expires from retrievals order by export_no`;
  const restored = await dump(target);
  expect(restored).toEqual(await dump(expired));
  expect(restored.map((row) => row["resumeTokenHash"] === null)).toEqual([true, false]);

  await expired.sql`update retrievals set resume_token_hash = null where export_no = 2`;
  expect(
    (await exportInstance(expired.sql, join(archive, "half-resume"), { secret: secretA })).findings.join("\n"),
  ).toContain("keeps only half of its resume token");
});

it("restores an account that holds more drafts than an account may add today", async () => {
  const full = await fresh();
  await seed(full);
  const held = MAX_BLOBS_PER_ACCOUNT + 1;
  await full.sql`insert into drafts (account_id, blob_id, data, updated_day)
    select (select id from accounts), 'd' || n, '\\x00', '2026-11-01' from generate_series(1, ${held}::int) n`;
  const directory = join(archive, "over-cap");
  expect((await exportInstance(full.sql, directory, { secret: secretA })).findings).toEqual([]);
  const target = await fresh();
  await importArchive(target.sql, directory, { secret: secretA });
  expect(await target.sql`select count(*)::int as drafts from drafts where blob_id like 'd%'`).toEqual([
    { drafts: held },
  ]);
});

it("adds a change's commitments in one statement, counting only the new ones", async () => {
  const database = await fresh();
  expect(await database.storage.insertCommitments("members", ["11", "12", "12"])).toBe(2);
  expect(await database.storage.insertCommitments("members", ["12", "13"])).toBe(1);
  expect(await database.storage.insertCommitment({ groupId: "members", commitment: "13" })).toBe(false);
  expect(await database.storage.insertCommitment({ groupId: "members", commitment: "14" })).toBe(true);
});
