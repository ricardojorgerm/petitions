// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `instance:import --recover` (docs/instance-export-import.md#damaged-archives): what a damaged archive still
 * restores, and that nothing whose restriction was lost comes back visible or usable. The frozen sample archive is
 * imported once and exported again with a small module whose records name core owners.
 */
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { currentEpoch, ensureTicketEpochs } from "@petitions/core";
import { sealManifest, type ArchiveKind } from "@petitions/core/archive";
import { createTestDatabase, type TestDatabase } from "@petitions/adapter-postgres/testing";
import { toBase64Url } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { createApp } from "../src/app.ts";
import { buildDependencies } from "../src/dependencies.ts";
import type { ImportOptions } from "../src/archive/archive-files.ts";
import {
  ArchiveRefused,
  archiveRecordCount,
  exportInstance,
  importArchive,
  moduleStatus,
  verifyDatabase,
} from "../src/archive/instance-archive.ts";
import { pluginRecordArchive } from "../src/archive/plugin-archive.ts";
import { changeRecord, changeRecords, manifestOf, unreadLog } from "./archive-edits.ts";
import { importServerPlugins, importServerPluginsTolerantly, type ServerPlugin } from "../src/plugins.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "instance-archive-v4");
const secret = new Uint8Array(32).fill(42); // The fixture's test secret.
// The test looks up each petition in the fixture by address.
let OPEN: string; // "mais-arvores": open, with the one withdrawal notice.
let REMOVED: string; // "removida"

/** A module with one kind whose records belong to an account, a petition, both or neither. */
const notes: ServerPlugin = {
  id: "recovery-notes",
  setup: () => ({}),
  archive: pluginRecordArchive(
    async (sql) => {
      await sql`create table if not exists recovery_notes (id text primary key, account_id text, petition_id text)`;
    },
    {
      note: {
        table: "recovery_notes",
        fields: ["id", "accountId", "petitionId"],
        order: ["id"],
        owners: { accountId: "account", petitionId: "petition" },
      },
    },
    [],
  ),
};

const scratch = mkdtempSync(join(tmpdir(), "archive-recovery-"));
const databases: TestDatabase[] = [];
const fresh = async () => {
  const database = await createTestDatabase();
  databases.push(database);
  return database;
};
let source: TestDatabase;
let base: string;
let author: string;

beforeAll(async () => {
  source = await fresh();
  const fixture = join(scratch, "fixture");
  cpSync(FIXTURE, fixture, { recursive: true });
  await importArchive(source.sql, fixture, { secret });
  await notes.archive!.migrate(source.sql);
  const bySlug = new Map(
    (
      await source.sql<{ slug: string; id: string; authorAccountId: string }[]>`select slug, id, author_account_id
        from petitions where slug in ('mais-arvores', 'removida')`
    ).map((row) => [row.slug, row]),
  );
  OPEN = bySlug.get("mais-arvores")!.id;
  REMOVED = bySlug.get("removida")!.id;
  author = bySlug.get("mais-arvores")!.authorAccountId;
  await source.sql`insert into recovery_notes values
    ('of-open', null, ${OPEN}), ('of-removed', null, ${REMOVED}), ('of-author', ${author}, null),
    ('of-a-deleted-account', 'deleted-before-export', null), ('unowned', null, null)`;
  base = join(scratch, "base");
  expect((await exportInstance(source.sql, base, { secret, plugins: [notes] })).findings).toEqual([]);
});
afterAll(async () => {
  try {
    for (const database of databases) await database.drop();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

let copies = 0;
const copy = () => {
  const directory = join(scratch, `copy-${++copies}`);
  cpSync(base, directory, { recursive: true });
  return directory;
};
const recordPath = (directory: string, kind: ArchiveKind) => join(directory, manifestOf(directory).records[kind].file);

const recover = async (directory: string, options: Partial<ImportOptions> = {}) => {
  const target = await fresh();
  const result = await importArchive(target.sql, directory, {
    secret,
    recover: true,
    migrate: true,
    plugins: [notes],
    ...options,
  });
  return { target, result, notes: result.notes.join("\n") };
};
/** Imports at a moment, for notes that depend on which epochs are still running. */
const recoverAt = async (now: string, directory: string) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
  return recover(directory).finally(() => vi.useRealTimers());
};
/** The scheduler's context on a restored database, at a moment during the fixture's first epoch. */
const duringFirstEpoch = async (target: TestDatabase) =>
  (
    await buildDependencies({
      config: testConfig(),
      region: portugal,
      storage: target.storage,
      serverSecret: secret,
      mailer: { send: async () => {} },
      clock: { now: () => new Date("2026-10-23T12:00:00.000Z") },
    })
  ).context;
const queuedEntries = async (target: TestDatabase) =>
  (await target.sql<{ n: number }[]>`select count(*)::int as n from transparency_queue`)[0]!.n;
const ids = async (database: TestDatabase, table: string) =>
  (await database.sql.unsafe(`select id from "${table}" order by id`)).map((row) => row["id"]);

describe("plugin records under --recover", () => {
  it("keeps the records whose owners were restored and reports each one it leaves out", async () => {
    const directory = copy();
    await changeRecord(directory, "withdrawalNotice", 0, (record) => {
      record["sealedStatement"] = "not bytes!";
    });
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/recovery-notes\/note record \d omitted: its petition was omitted/);
    expect(await ids(target, "recovery_notes")).toEqual(["of-a-deleted-account", "of-author", "of-removed", "unowned"]);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("when an owner cannot be read, keeps only records whose owners were restored", async () => {
    const directory = copy();
    unlinkSync(recordPath(directory, "account"));
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/account: all \d+ records omitted/);
    expect(await target.sql`select 1 from accounts`).toHaveLength(0);
    expect(await target.sql`select 1 from petitions`).toHaveLength(0);
    expect(await ids(target, "recovery_notes")).toEqual(["unowned"]);
  });

  it("treats a module whose file is damaged as missing: refused, or skipped with a warning", async () => {
    const directory = copy();
    appendFileSync(join(directory, manifestOf(directory).plugins["recovery-notes"]!["note"]!.file), "damage");
    const refused = recover(directory);
    await expect(refused).rejects.toBeInstanceOf(ArchiveRefused);
    await expect(refused).rejects.toThrow(/recovery-notes.*--skip-missing-plugins.*may become visible/);
    const { target, result } = await recover(directory, { skipMissingPlugins: true });
    expect(result.notes.filter((note) => note.includes("recovery-notes"))).toEqual([
      expect.stringMatching(/^Skipping plugin recovery-notes \(5 records, its files failed verification\).*visible/),
    ]);
    expect(await target.sql`select 1 from petitions`).toHaveLength(3);
    expect(await ids(target, "recovery_notes")).toEqual([]);
  });

  it("refuses a module that is not configured before staging anything", async () => {
    const target = await fresh();
    await expect(importArchive(target.sql, copy(), { secret, recover: true })).rejects.toThrow(
      /not configured here \(recovery-notes\)\. Configure them in SERVER_PLUGINS or pass --skip-missing-plugins/,
    );
  });
});

describe("restrictions under --recover", () => {
  it("restores an epoch whose spent tickets cannot all be read as ended, and never announces it again", async () => {
    const directory = copy();
    await changeRecord(directory, "spentTicket", 0, (record) => {
      record["ticketHash"] = "not bytes!";
    });
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/Ticket epoch 2026-10-22 restored as ended/);
    // Imported after its redemption ended, it costs nothing more.
    expect(report).not.toMatch(/can no longer be used|unavailable|current epoch/);
    const epochs = await target.sql`select t.epoch_id, t.destroyed, bool_and(k.private_key_sealed is null) as keys_gone,
        bool_and(k.public_key_spki is not null) as public
      from ticket_keys t join ticket_epoch_keys k using (epoch_id) group by t.epoch_id order by t.epoch_id`;
    expect(epochs.map((epoch) => [epoch["epochId"], epoch["destroyed"], epoch["keysGone"]])).toEqual([
      ["2026-10-22", true, true],
      ["2026-10-29", false, false],
    ]);
    expect(epochs[0]).toMatchObject({ public: true });

    // The scheduler, during that epoch: the epoch exists, so nothing is made or announced again, nothing is issued.
    const context = await duringFirstEpoch(target);
    const queued = await queuedEntries(target);
    await ensureTicketEpochs(context);
    expect(await queuedEntries(target)).toBe(queued);
    expect(await currentEpoch(context)).toBeUndefined();
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("says what a retired epoch stops, by whether it still issues or still redeems", async () => {
    const directory = copy();
    await changeRecord(directory, "spentTicket", 0, (record) => {
      record["ticketHash"] = "not bytes!";
    });
    const issuing = await recoverAt("2026-10-23T12:00:00Z", directory);
    expect(issuing.notes).toMatch(
      /Ticket epoch 2026-10-22 restored as ended.*already issued in this epoch can no longer be used, and member and guest signing .*unavailable until 2026-10-29T00:00:00\.000Z, when the next epoch starts\./,
    );
    const redeeming = await recoverAt("2026-10-30T12:00:00Z", directory);
    expect(redeeming.notes).toMatch(
      /Ticket epoch 2026-10-22 restored as ended.*Tickets, admissions and allowances already issued in it can no longer be used, though they could have been until 2026-11-01T00:00:00\.000Z\./,
    );
    expect(redeeming.notes).not.toMatch(/unavailable/);
  });

  const epochColumns = (database: TestDatabase) => database.sql`select t.epoch_id, t.issue_from, t.issue_until,
      t.redeem_until, t.protocol, k.purpose, k.public_key_spki
    from ticket_keys t join ticket_epoch_keys k using (epoch_id) order by t.epoch_id, k.purpose`;

  it("rebuilds lost ticket epochs as ended from the log and the manifest's copy of their public keys", async () => {
    const directory = copy();
    appendFileSync(recordPath(directory, "ticketEpoch"), "damage");
    // Imported during the first epoch, so both epochs are still ahead and their outage is stated.
    const { target, notes: report } = await recoverAt("2026-10-23T12:00:00Z", directory);
    expect(report).toMatch(/ticketEpoch: all 2 records omitted/);
    expect(report).not.toMatch(/ticketEpoch record/);
    expect(report).toMatch(
      /Ticket epoch 2026-10-22 rebuilt as ended .*already issued in this epoch can no longer be used, .*unavailable until 2026-10-29T00:00:00\.000Z, and the next epoch is rebuilt the same way\./,
    );
    expect(report).toMatch(
      /Ticket epoch 2026-10-29 rebuilt as ended .*unavailable until 2026-11-05T00:00:00\.000Z, when the next epoch starts with a fresh key\./,
    );
    expect(report).not.toMatch(/announced twice/);
    expect(await epochColumns(target)).toEqual(await epochColumns(source));
    expect(await target.sql`select epoch_id from ticket_epoch_keys where private_key_sealed is not null`).toEqual([]);

    const context = await duringFirstEpoch(target);
    const queued = await queuedEntries(target);
    await ensureTicketEpochs(context);
    expect(await queuedEntries(target)).toBe(queued);
    expect(await currentEpoch(context)).toBeUndefined();
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("keeps a lost epoch out, and says it will be announced again, when the manifest's copy fails its logged hash", async () => {
    const directory = copy();
    appendFileSync(recordPath(directory, "ticketEpoch"), "damage");
    const manifest = manifestOf(directory);
    const first = manifest.epochKeys.find(({ epochId }) => epochId === "2026-10-22")!;
    first.publicKeys.guest = first.publicKeys.admission;
    const { digest: _digest, ...body } = manifest;
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(await sealManifest(body)));
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(
      /Ticket epoch 2026-10-22 is left out, though the log announces its keys: the manifest's copy of its public keys does not match the log's announcements\. .*announced twice/,
    );
    // Imported after both epochs ended: rebuilding the one that remains stops no signing.
    expect(report).toMatch(/Ticket epoch 2026-10-29 rebuilt as ended .*its private keys are lost\./);
    expect(report).not.toMatch(/unavailable until/);
    expect(new Set((await epochColumns(target)).map((epoch) => epoch["epochId"]))).toEqual(new Set(["2026-10-29"]));
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);

    // On its first start during that epoch, the scheduler makes and announces its four keys again.
    const queued = await queuedEntries(target);
    await ensureTicketEpochs(await duringFirstEpoch(target));
    expect(await queuedEntries(target)).toBe(queued + 4);
  });

  it("keeps a petition out when its withdrawal notice cannot be read, so a withdrawn signature is not delivered", async () => {
    const directory = copy();
    await changeRecord(directory, "withdrawalNotice", 0, (record) => {
      record["sealedStatement"] = "not bytes!";
    });
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/withdrawalNotice record 1 omitted/);
    expect(report).toMatch(/petition record \d omitted: its withdrawal notices could not be verified/);
    expect(await ids(target, "petitions")).not.toContain(OPEN);
    expect(await target.sql`select 1 from petitions`).toHaveLength(2);
    expect(await target.sql`select 1 from submissions where petition_id=${OPEN}`).toHaveLength(0);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("keeps what a lost retrieval delivered, unexported, so the author's next export delivers it again", async () => {
    const directory = copy();
    appendFileSync(recordPath(directory, "retrieval"), "damage");
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/retrieval: all 1 records omitted/);
    expect(report).toMatch(/submission: 3 records were delivered by a retrieval that was lost/);
    expect(report).toMatch(/withdrawalNotice: 1 records were delivered by a retrieval that was lost/);
    expect(await ids(target, "petitions")).toContain(OPEN);
    expect(await target.sql`select 1 from submissions where export_no is not null`).toHaveLength(0);
    expect(await target.sql`select 1 from submissions`).toHaveLength(8);
    expect(await target.sql`select 1 from withdrawal_notices where export_no is null`).toHaveLength(1);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("holds back what the kinds the export could not save whole protected, though their files verify", async () => {
    const directory = copy();
    const manifest = manifestOf(directory);
    manifest.problems = [
      { scope: "kind", part: "spentTicket", reason: "connection lost", written: 0 },
      { scope: "kind", part: "withdrawalNotice", reason: "a row could not be read", skipped: 1 },
    ];
    const { digest: _digest, ...body } = manifest;
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(await sealManifest(body)));
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/The export could not save everything: kind spentTicket: connection lost/);
    // Tickets spent but not saved could be spent again: every epoch comes back ended.
    expect(await target.sql`select epoch_id from ticket_keys where not destroyed`).toEqual([]);
    // A withdrawal notice not saved would let a withdrawn signature reach its author.
    expect(await target.sql`select 1 from submissions`).toHaveLength(0);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("keeps out every petition with submissions when the withdrawal notices cannot be read at all", async () => {
    const directory = copy();
    unlinkSync(recordPath(directory, "withdrawalNotice"));
    const { target } = await recover(directory);
    expect(await target.sql`select 1 from petitions`).toHaveLength(0);
    expect(await target.sql`select 1 from accounts`).toHaveLength(6);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });
});

describe("seeded state under --recover", () => {
  it("rebuilds lost site limits from the latest limit change, and seeds defaults only when there is none", async () => {
    const withChange = copy();
    unlinkSync(recordPath(withChange, "limits"));
    const rebuilt = await recover(withChange);
    expect(rebuilt.notes).toMatch(/Rebuilt the site limits from the latest limit change kept \(revision 1\)/);
    expect(await rebuilt.target.storage.getSiteLimits()).toEqual(await source.storage.getSiteLimits());

    const without = copy();
    unlinkSync(recordPath(without, "limits"));
    unlinkSync(recordPath(without, "limitChange"));
    const seeded = await recover(without);
    expect(seeded.notes).toMatch(/Restored the default site limits: no limit change was kept/);
    expect((await seeded.target.storage.getSiteLimits()).revision).toBe(0);
  });

  it("says where the transparency log was cut and what that contradicts", async () => {
    const directory = copy();
    await changeRecord(directory, "log", 18, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(/log record 21 omitted: follows an unverifiable log entry/);
    expect(report).toMatch(
      /The transparency log was cut after entry 18\. Everything it recorded later is left out with it: petitions published later.*contradicted/,
    );
    expect(report).not.toMatch(/group records/);
    expect(await target.sql`select max(seq)::int as seq from transparency_log`).toEqual([{ seq: 18 }]);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });
});

describe("log entries this release cannot read", () => {
  // Entries nothing else depends on, so what each import keeps follows from the log alone.
  const unread = async () => {
    const directory = copy();
    expect(await unreadLog(directory, ["retrieval", "change"])).toBe(4);
    return directory;
  };
  const logSeqs = async (database: TestDatabase) =>
    (await database.sql<{ seq: number }[]>`select seq::int from transparency_log order by seq`).map(({ seq }) => seq);

  it("are refused by a strict import, which names --rescue log", async () => {
    const directory = await unread();
    const target = await fresh();
    const refusal = importArchive(target.sql, directory, { secret, plugins: [notes] });
    await expect(refusal).rejects.toMatchObject({ recoverable: true });
    await expect(refusal).rejects.toThrow(
      /^4 log entries chain, but this release cannot read them.*--recover --rescue log/,
    );
  });

  it("cut the log under --recover alone, where the first of them stands", async () => {
    const { target, notes: report } = await recover(await unread());
    expect(report).toMatch(/log record 14 omitted: this release cannot read its payload/);
    expect(report).toMatch(/The transparency log was cut after entry 13\./);
    expect(await logSeqs(target)).toHaveLength(13);
  });

  it("are kept unread under --rescue log, and the log is cut only where it stops chaining", async () => {
    const directory = await unread();
    const { target, result } = await recover(directory, { rescues: ["log"] });
    expect(result.rescued).toMatchObject({ unreadableLog: 4, added: 1 });
    expect(result.notes).toContain(
      "--rescue log keeps the 4 log entries that chain but that this release cannot read. Nothing is read from them, so a record that needs what they say is left out unless another rescue keeps it",
    );
    expect(result.notes.join("\n")).not.toMatch(/omitted|cut/);
    // The 21 entries kept, and the one saying the log was recovered.
    expect(await logSeqs(target)).toEqual(Array.from({ length: 22 }, (_, index) => index + 1));
    expect(await ids(target, "petitions")).toEqual(await ids(source, "petitions"));
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);

    // A break in the chain still cuts it.
    await changeRecord(directory, "log", 18, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const cut = await recover(directory, { rescues: ["log"] });
    expect(cut.notes).toMatch(/The transparency log was cut after entry 18\./);
    expect(cut.result.rescued?.unreadableLog).toBe(2);
  });

  it("are counted by a dry run, which writes nothing", async () => {
    const directory = await unread();
    const { target, result } = await recover(directory, { rescues: ["log"], dryRun: true });
    expect(result.rescued).toMatchObject({ unreadableLog: 4, added: 1 });
    expect(result.rows).toBe(archiveRecordCount(manifestOf(directory)) + 1);
    expect(result.notes).toContainEqual(expect.stringMatching(/^--rescue log keeps the 4 log entries/));
    expect(await logSeqs(target)).toEqual([]);
    expect(await ids(target, "accounts")).toEqual([]);
  });
});

describe("rescue options", () => {
  const unread = async (kinds: readonly string[]) => {
    const directory = copy();
    await unreadLog(directory, kinds);
    return directory;
  };
  const logged = (database: TestDatabase, kind: string) =>
    database.sql<{ seq: number; day: string; payload: string; entryHash: string }[]>`select seq::int, day::text,
      payload, encode(entry_hash, 'hex') as entry_hash from transparency_log where kind = ${kind} order by seq`;
  const count = async (database: TestDatabase, query: string) =>
    (await database.sql.unsafe<{ n: number }[]>(`select count(*)::int as n from ${query}`))[0]!.n;
  /** The entries of `kind` after the one saying the log was recovered. */
  const announcedAgain = async (database: TestDatabase, kind: string) => {
    const [recovered] = await logged(database, "recovered");
    return (await logged(database, kind)).filter(({ seq }) => seq > recovered!.seq);
  };

  it("keep petitions the log does not publish on their authors' signatures, closed and announced again", async () => {
    const directory = await unread(["publish", "moderation"]);
    const { target, result, notes: report } = await recover(directory, { rescues: ["log", "petitions"] });
    // The removed petition's text is erased, so only the log could vouch for it.
    expect(report).toMatch(/petition record \d omitted: publication is logged 0 times/);
    expect(await ids(target, "petitions")).toEqual((await ids(source, "petitions")).filter((id) => id !== REMOVED));
    expect(result.rescued).toMatchObject({ unreadableLog: 7, ownSignature: 2, added: 1 + 2 + 2 + 1 + 1 });
    const [recovered] = await logged(target, "recovered");
    const [head] = await target.sql<{ entryHash: string }[]>`select encode(entry_hash, 'hex') as entry_hash
      from transparency_log where seq = ${recovered!.seq - 1}`;
    expect(JSON.parse(recovered!.payload)).toEqual({
      kind: "recovered",
      petitionId: null,
      day: recovered!.day,
      data: {
        archiveDigest: manifestOf(directory).digest,
        previousHead: head!.entryHash,
        previousSeq: 21,
        rescues: ["log", "petitions"],
      },
    });
    // The open petition is closed; the purged one stays as it was.
    expect(await target.sql`select state, closed_on::text as closed_on from petitions where id = ${OPEN}`).toEqual([
      { state: "closed", closedOn: recovered!.day },
    ]);
    expect(await announcedAgain(target, "publish")).toHaveLength(2);
    // Its moderation stands on its actions, and is announced again.
    expect(await announcedAgain(target, "moderation")).toHaveLength(2);
    expect(await announcedAgain(target, "change")).toEqual([
      expect.objectContaining({ payload: expect.stringContaining('"content":{"by":"recovery"}') }),
    ]);
    const signatures = `submissions where petition_id = '${OPEN}'`;
    expect(await count(target, signatures)).toBe(await count(source, signatures));
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);

    // Exported again, it imports strictly: the entries it cannot read come before the recovery that kept them.
    const again = join(scratch, `again-${++copies}`);
    expect((await exportInstance(target.sql, again, { secret, plugins: [notes] })).findings).toEqual([]);
    await importArchive((await fresh()).sql, again, { secret, plugins: [notes], migrate: true });
    // One it cannot read after that recovery is still refused: the close, where the earlier changes come before it.
    expect(await unreadLog(again, ["change"])).toBe(4);
    await expect(
      importArchive((await fresh()).sql, again, { secret, plugins: [notes], migrate: true }),
    ).rejects.toThrow(/^1 log entries chain, but this release cannot read them/);
  });

  it("close a petition kept on its author's signature in adhesion as the lifecycle does: archived", async () => {
    const directory = await unread(["publish", "moderation"]);
    await changeRecord(
      directory,
      "petition",
      (record) => record["id"] === OPEN,
      (record) => {
        Object.assign(record, {
          state: "adhesion",
          closedOn: "2026-10-30",
          deliveredOn: "2026-10-31",
          admittedOn: "2026-10-31",
          adhesionEndsOn: "2099-01-01",
        });
      },
    );
    const { target } = await recover(directory, { rescues: ["log", "petitions"] });
    const [recovered] = await logged(target, "recovered");
    expect(await target.sql`select state, archived_on::text as archived_on from petitions where id = ${OPEN}`).toEqual([
      { state: "archived", archivedOn: recovered!.day },
    ]);
    expect(await announcedAgain(target, "change")).toEqual([
      expect.objectContaining({ payload: expect.stringContaining('"state":"archived"') }),
    ]);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("do not keep a petition whose stored signature does not verify", async () => {
    const directory = await unread(["publish"]);
    await changeRecord(
      directory,
      "petition",
      (record) => record["id"] === OPEN,
      (record) => {
        const version = record["version"] as Record<string, string>;
        const evidence = JSON.parse(version["publishEvidence"]!) as { assertion: { signature: string } };
        evidence.assertion.signature = toBase64Url(new Uint8Array(70));
        version["publishEvidence"] = JSON.stringify(evidence);
      },
    );
    const { target, notes: report } = await recover(directory, { rescues: ["log", "petitions"] });
    expect(report).toMatch(/petition record \d omitted: the author's publication signature does not verify/);
    expect(await ids(target, "petitions")).not.toContain(OPEN);
  });

  it("keep ticket epochs on the archive's copy of their keys, ended, with their spent records", async () => {
    const directory = await unread(["ticket-key", "admission-key", "guest-key", "guest-withdrawal-key"]);
    const lost = await recover(directory, { rescues: ["log"] });
    expect(await count(lost.target, "ticket_keys")).toBe(0);

    const { target, result, notes: report } = await recover(directory, { rescues: ["log", "epochs"] });
    expect(result.rescued).toMatchObject({ unreadableLog: 8, keyCopy: 2 });
    expect(await target.sql`select epoch_id, destroyed from ticket_keys order by epoch_id`).toEqual([
      { epochId: "2026-10-22", destroyed: true },
      { epochId: "2026-10-29", destroyed: true },
    ]);
    expect(await count(target, "ticket_epoch_keys where private_key_sealed is not null")).toBe(0);
    expect(await count(target, "spent_tickets")).toBe(await count(source, "spent_tickets"));
    expect(report).toMatch(/restored as ended, without its private keys: the log does not announce its keys/);
    for (const kind of ["ticket-key", "admission-key", "guest-key", "guest-withdrawal-key"])
      expect(await announcedAgain(target, kind)).toHaveLength(2);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("announce again a group's roots the log does not announce readably, on their commitments", async () => {
    const { target, result } = await recover(await unread(["group-roots"]), { rescues: ["log"] });
    expect(result.rescued).toMatchObject({ unreadableLog: 2, groupRoots: 2 });
    expect(await count(target, "group_roots")).toBe(await count(source, "group_roots"));
    expect(await announcedAgain(target, "group-roots")).toHaveLength(2);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("restart a log whose chain breaks: what holds becomes a retired log, which the new log's first entry names", async () => {
    const directory = copy();
    const archived = manifestOf(directory).records.log.count;
    await changeRecord(directory, "log", 18, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const { target, result, notes: report } = await recover(directory, { rescues: ["restart"] });
    expect(result.rescued).toMatchObject({ cutLog: archived - 18, retired: 18 });
    expect(report).toMatch(/^--rescue restart starts a new public log\. The 18 entries/m);
    expect(report).not.toMatch(/contradicted by the new entries/);
    // The retired log is the archive's, as it was, as far as it chains.
    const chain = (database: TestDatabase, table: string) =>
      database.sql<{ seq: number; payload: string; entryHash: string }[]>`select seq::int, payload,
        encode(entry_hash, 'hex') as entry_hash from ${database.sql(table)} where seq <= 18 order by seq`;
    expect(await chain(target, "transparency_log_retired")).toEqual(await chain(source, "transparency_log"));
    expect(await count(target, "transparency_log_retired where generation <> 1")).toBe(0);
    const [first, ...announced] = await target.sql<{ kind: string; payload: string }[]>`select kind, payload
      from transparency_log order by seq`;
    const [head] = await chain(source, "transparency_log").then((rows) => rows.slice(-1));
    expect(JSON.parse(first!.payload)).toMatchObject({
      kind: "recovered",
      data: { previousHead: head!.entryHash, previousSeq: 18, retiredGeneration: 1, rescues: ["restart"] },
    });
    // What the retired log announced, and what the instance keeps, is announced again in the new one.
    for (const kind of ["publish", "moderation", "ticket-key", "group-roots"])
      expect([kind, announced.filter((entry) => entry.kind === kind).length]).toEqual([
        kind,
        await count(target, `transparency_log_retired where kind = '${kind}'`),
      ]);
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);

    // Exported again, it imports strictly; its retired log is served read-only, in fixed pages, and named.
    const again = join(scratch, `again-${++copies}`);
    expect((await exportInstance(target.sql, again, { secret, plugins: [notes] })).findings).toEqual([]);
    const restored = await fresh();
    await importArchive(restored.sql, again, { secret, plugins: [notes], migrate: true });
    expect(await chain(restored, "transparency_log_retired")).toEqual(await chain(source, "transparency_log"));
    const app = createApp(
      await buildDependencies({
        config: testConfig({ submission: { responseFloorMilliseconds: 0, logPageSize: 5 } }),
        region: portugal,
        storage: restored.storage,
        serverSecret: secret,
        mailer: { send: async () => {} },
      }),
    );
    const page = async (query: string) => {
      const response = await app.request(`/api/transparency/retired?${query}`);
      return {
        status: response.status,
        body: (await response.json()) as { entries: { seq: number }[]; next: number | null },
      };
    };
    expect((await page("generation=1&page=0")).body).toMatchObject({
      next: 1,
      entries: [{ seq: 1 }, {}, {}, {}, { seq: 5 }],
    });
    expect((await page("generation=1&page=3")).body).toMatchObject({
      next: null,
      entries: [{ seq: 16 }, {}, { seq: 18 }],
    });
    expect((await page("generation=2")).body).toMatchObject({ next: null, entries: [] });
    expect((await page("generation=0")).status).toBe(400);
    const logs = await (await app.request("/registos")).text();
    expect(logs).toContain('<a href="/api/transparency/retired?generation=1">Histórico anterior</a>');
    expect(logs).toMatch(/Este registo recomeçou a \d+ \w+ \d{4}, a partir de um arquivo\./);
  });

  it("say passkeys made under another release may not unlock accounts", async () => {
    const { notes: report } = await recover(copy(), { release: "r2" });
    expect(report).toContain(
      "Accounts are restored. The archive comes from release unknown and this is release r2: passkeys made under another release may not unlock their accounts; recovery codes will (see docs/instance-export-import.md).",
    );
    const same = join(scratch, "same-release");
    await exportInstance(source.sql, same, { secret, plugins: [notes], release: "r2" });
    expect((await recover(same, { release: "r2" })).notes).not.toMatch(/Accounts are restored/);
  });
});

describe("what the report says under --recover", () => {
  it("says a petition's signature log restarts and forks, while its signatures still reach the author", async () => {
    const directory = copy();
    // The open petition's second entry: it and the one after it are left out.
    const secondOfOpen = (record: Record<string, unknown>) => record["petitionId"] === OPEN && record["seq"] === 2;
    await changeRecord(directory, "signatureLog", secondOfOpen, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const { target, notes: report } = await recover(directory);
    expect(report).toMatch(
      new RegExp(
        `The signature log of petition ${OPEN} was cut before entry 2: its public signature count restarts .*fork\\. The signatures themselves are kept and still reach the author\\.`,
      ),
    );
    expect(report.match(/The signature log of petition/g)).toHaveLength(1);
    const submissions = (database: TestDatabase) => database.sql`select id from submissions order by id`;
    expect(await submissions(target)).toEqual(await submissions(source));
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });

  it("says when the log was cut because a group's data was lost", async () => {
    const directory = copy();
    unlinkSync(recordPath(directory, "group"));
    const { notes: report } = await recover(directory);
    expect(report).toMatch(
      /The transparency log was cut after entry \d+\. Entry \d+ announces membership roots whose group records were lost or do not match \(group members has an announcement without matching roots\), so the cut follows from lost group data\. Everything it recorded later is left out with it: petitions published later, later moderation .*ticket epochs announced later\./,
    );
  });

  it("says that deleted author identifiers can be registered again when tombstones are lost", async () => {
    const directory = copy();
    await changeRecord(directory, "deletedAccount", 0, (record) => {
      record["accountMac"] = 7;
    });
    const { notes: report } = await recover(directory);
    expect(report).toMatch(
      /Deleted-account tombstones were left out\. Deleted author identifiers could be registered again\./,
    );
  });

  it("reports a file that fails its hash once, not also its records", async () => {
    const directory = copy();
    await changeRecord(directory, "credential", 0, (record) => {
      record["publicKey"] = "not bytes!";
    });
    appendFileSync(recordPath(directory, "credential"), "damage");
    const { notes: report } = await recover(directory);
    expect(report).toMatch(/credential: all 5 records omitted; source file failed verification/);
    expect(report).not.toMatch(/credential record/);
  });

  it("returns its notes with the result, after the import succeeds, and never logs them before", async () => {
    const directory = copy();
    await changeRecord(directory, "withdrawalNotice", 0, (record) => {
      record["sealedStatement"] = "not bytes!";
    });
    const logged: string[] = [];
    const { result } = await recover(directory, { log: (line) => logged.push(line) });
    expect(result.notes).toContainEqual(expect.stringMatching(/^withdrawalNotice record 1 omitted/));
    expect(logged.filter((line) => result.notes.includes(line))).toEqual([]);
  });

  it("tells the operator to delete a staged copy an interrupted recovery left beside the archive", async () => {
    const directory = copy();
    const stale = join(scratch, `.${directory.split("/").at(-1)}.recovery-interrupted`);
    mkdirSync(stale);
    const logged: string[] = [];
    await recover(directory, { log: (line) => logged.push(line) });
    expect(logged).toContainEqual(
      `${stale} was left by an earlier recovery that did not finish. It holds a copy of the archive's private records: delete it (rm -r ${stale}).`,
    );
  });
});

describe("strict import", () => {
  it("restores signature logs whose petitions' entries are interleaved, as the checker accepts them", async () => {
    const directory = copy();
    await changeRecords(directory, "signatureLog", (records) => {
      records.sort((a, b) => Number(a["seq"]) - Number(b["seq"]));
      expect(new Set(records.slice(0, 2).map((record) => record["petitionId"])).size).toBe(2);
    });
    const target = await fresh();
    await importArchive(target.sql, directory, { secret, migrate: true, plugins: [notes] });
    expect(await verifyDatabase(target.sql, [notes])).toEqual([]);
  });
});

describe("refusals say what to do", () => {
  it("calls an archive whose file fails its hash damaged, and points to --recover", async () => {
    const directory = copy();
    appendFileSync(recordPath(directory, "blob"), "damage");
    await expect(importArchive((await fresh()).sql, directory, { secret, plugins: [notes] })).rejects.toThrow(
      /^the archive is damaged: records\/blob\.ndjson\.gz cannot be read \(.*\)\. Use an undamaged copy, or, when there is none, import into an empty database with --recover/,
    );
  });

  it("calls an archive damaged whose manifest lists a file of no bytes that holds records", async () => {
    const directory = copy();
    const manifest = manifestOf(directory);
    manifest.records.report.bytes = 0;
    const { digest: _digest, ...body } = manifest;
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(await sealManifest(body)));
    await expect(importArchive((await fresh()).sql, directory, { secret, plugins: [notes] })).rejects.toThrow(
      /^the archive is damaged: records\/report\.ndjson\.gz cannot be read/,
    );
  });

  it("under --recover, refuses to stage a copy beside an archive inside a git working tree", async () => {
    const repository = join(scratch, "repository");
    mkdirSync(join(repository, ".git"), { recursive: true });
    const directory = join(repository, "archive");
    cpSync(copy(), directory, { recursive: true });
    await expect(recover(directory)).rejects.toThrow(/inside the git working tree .*write it outside the repository/);
    expect(readdirSync(repository).sort()).toEqual([".git", "archive"]);
  });

  it("imports without a module that is skipped anyway, though its file is damaged, and says so", async () => {
    const directory = copy();
    appendFileSync(join(directory, manifestOf(directory).plugins["recovery-notes"]!["note"]!.file), "damage");
    const target = await fresh();
    const result = await importArchive(target.sql, directory, { secret, skipMissingPlugins: true, migrate: true });
    expect(result.notes).toContainEqual(
      expect.stringMatching(
        /^Skipping plugin recovery-notes \(5 records, not configured here; its files also failed verification\)/,
      ),
    );
    expect(await target.sql`select 1 from petitions`).toHaveLength(3);
  });

  it("under --recover, asks for a new empty database rather than --replace", async () => {
    const { target } = await recover(copy());
    const refused = importArchive(target.sql, copy(), { secret, recover: true, plugins: [notes] });
    await expect(refused).rejects.toThrow(/already holds data\. --recover imports only into an empty target/);
    await expect(refused).rejects.not.toThrow(/--replace/);
  });

  it("names a configured module without archive support, and export finds the data it leaves out", async () => {
    const bare: ServerPlugin = { id: "recovery-notes", setup: () => ({}) };
    await expect(importArchive((await fresh()).sql, copy(), { secret, plugins: [bare] })).rejects.toThrow(
      /archived plugins are configured here without archive support \(recovery-notes\)\. Configure the version of them that exported the archive or pass --skip-missing-plugins/,
    );
    expect(moduleStatus([bare])).toBe(
      "modules: recovery-notes (not archived: no archive support, back up its data separately)",
    );
    const exported = await exportInstance(source.sql, join(scratch, "without-hook"), { secret, plugins: [bare] });
    expect(exported.uncovered).toEqual(["recovery_notes"]);
    expect(
      (await exportInstance(source.sql, join(scratch, "with-hook"), { secret, plugins: [notes] })).uncovered,
    ).toEqual([]);
  });

  it("names the module whose archive hook is invalid, and for export loads the others", async () => {
    const importModule = async (url: string) => ({
      default: { id: url.slice("file:///".length, -".ts".length), setup: () => ({}), archive: { kinds: [] } },
    });
    await expect(importServerPlugins(["file:///bad-hook.ts"], importModule)).rejects.toThrow(
      /^server plugin bad-hook has an invalid archive hook/,
    );
    const { plugins, failed } = await importServerPluginsTolerantly(
      ["file:///bad-hook.ts", "file:///good.ts"],
      async (url) => (url.endsWith("good.ts") ? { default: { id: "good", setup: () => ({}) } } : importModule(url)),
    );
    expect(plugins.map(({ id }) => id)).toEqual(["good"]);
    expect(failed).toEqual([
      {
        url: "file:///bad-hook.ts",
        reason: expect.stringMatching(/^server plugin bad-hook has an invalid archive hook/),
      },
    ]);
  });
});
