// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it, vi } from "vitest";
import { GENESIS_HASH, LABELS, canonicalize, chainHash, sha256, toHex, utf8 } from "@petitions/crypto";
import {
  ARCHIVE_FORMAT,
  ARCHIVE_KINDS,
  ARCHIVE_VERSION,
  ArchiveChecker,
  archivedEpochKeys,
  checkManifest,
  decodeRecord,
  deriveRetrieval,
  encodeRecord,
  manifestDigest,
  sealManifest,
  type ArchiveManifest,
  type ArchiveRecords,
} from "../src/archive.ts";
import { groupOperationsHash } from "../src/services/membership/groups.ts";
import { keyAnnouncements } from "../src/services/membership/epoch-keys.ts";

const entries = Object.fromEntries(
  ARCHIVE_KINDS.map((kind) => [
    kind,
    { file: `records/${kind}.ndjson.gz`, count: 0, bytes: 20, sha256: "a".repeat(64) },
  ]),
) as ArchiveManifest["records"];
const day = "2026-11-01";
const epochKeys = {
  epochId: day,
  publicKeys: { ticket: "AQ", admission: "Ag", guest: "Aw", "guest-withdrawal": "BA" },
};
const key = (byte: number) => Uint8Array.of(byte);
/** An ended epoch whose keys `epochKeys` copies. */
const epoch: ArchiveRecords["ticketEpoch"] = {
  epochId: day,
  issueFrom: new Date(`${day}T00:00:00.000Z`),
  issueUntil: new Date("2026-11-08T00:00:00.000Z"),
  redeemUntil: new Date("2026-11-11T00:00:00.000Z"),
  destroyed: true,
  keys: {
    ticket: { publicKeySpki: key(1), privateKeySealed: null },
    admission: { publicKeySpki: key(2), privateKeySealed: null },
    guest: { publicKeySpki: key(3), privateKeySealed: null },
    "guest-withdrawal": { publicKeySpki: key(4), privateKeySealed: null },
  },
  protocol: {
    anonymityFloor: 5,
    slotMinutes: 60,
    ticketsPerDevicePerWeek: 3,
    ticketSlotsPerAccount: 2,
    ticketKeyBits: 3072,
  },
};

async function manifest() {
  return sealManifest({
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: "2026-11-06T00:00:00.000Z",
    migrations: ["001_release.sql"],
    records: entries,
    plugins: {},
    blobRevision: 0,
    epochKeys: [],
    excluded: [],
    serverSecretFingerprint: null,
  });
}

describe("archive manifest", () => {
  it("accepts a sealed manifest and rejects edits, other formats and other versions", async () => {
    const sound = await manifest();
    expect(await checkManifest(sound)).toEqual([]);
    expect(await checkManifest({ ...sound, createdAt: "later" })).toContain(
      "manifest digest does not match its content",
    );
    expect(await checkManifest({ ...sound, version: 1 })).toEqual([expect.stringContaining("not supported")]);
    expect(await checkManifest({ ...sound, format: "other" })).toEqual(["not an instance archive (format)"]);
    expect(await checkManifest(null)).toEqual(["manifest is not an object"]);
    const { digest: _digest, ...body } = sound;
    const { petition: _dropped, ...rest } = sound.records;
    const missing = { ...body, records: rest };
    expect(await checkManifest({ ...missing, digest: await manifestDigest(missing as typeof body) })).toEqual([
      expect.stringContaining("petition"),
    ]);
    const extra = await sealManifest({
      ...body,
      records: { ...sound.records, secrets: sound.records.account },
    } as typeof body);
    expect(await checkManifest(extra)).toEqual([expect.stringContaining("unknown record kind secrets")]);
  });

  it("rejects malformed metadata, counts, and plugin paths", async () => {
    const { digest: _digest, ...body } = await manifest();
    const pluginEntry = { ...body.records.account, file: "records/plugins/example/member.ndjson.gz" };
    const valid = await sealManifest({
      ...body,
      plugins: { example: { member: pluginEntry } },
      epochKeys: [epochKeys],
    });
    expect(await checkManifest(valid)).toEqual([]);
    // An export that could not read its migrations lists none.
    const unread = { ...body, migrations: [] };
    expect(await checkManifest({ ...unread, digest: await manifestDigest(unread) })).toEqual([]);
    for (const change of [
      { epochKeys: null },
      { epochKeys: [epochKeys, epochKeys] },
      { epochKeys: [{ ...epochKeys, privateKeys: epochKeys.publicKeys }] },
      { epochKeys: [{ ...epochKeys, epochId: 1 }] },
      { epochKeys: [{ ...epochKeys, publicKeys: { ...epochKeys.publicKeys, guest: "not base64url!" } }] },
      { epochKeys: [{ ...epochKeys, publicKeys: { ...epochKeys.publicKeys, guest: "" } }] },
      { epochKeys: [{ ...epochKeys, publicKeys: { ticket: "AQ", admission: "Ag", guest: "Aw" } }] },
      { epochKeys: [{ ...epochKeys, publicKeys: { ...epochKeys.publicKeys, other: "BQ" } }] },
      { records: [] },
      { records: null },
      { createdAt: "never" },
      { excluded: "nothing" },
      { serverSecretFingerprint: "invalid" },
      { migrations: ["001_release.sql", "001_release.sql"] },
      { migrations: [1] },
      { blobRevision: 1.5 },
      { records: { ...body.records, account: { ...body.records.account, bytes: -1 } } },
      { records: { ...body.records, account: { ...body.records.account, count: 1.5 } } },
      { plugins: { "../example": { member: pluginEntry } } },
      { plugins: { example: { "../member": pluginEntry } } },
      { plugins: { example: { member: { ...pluginEntry, file: "records/account.ndjson.gz" } } } },
    ]) {
      const invalid = { ...body, ...change };
      expect(await checkManifest({ ...invalid, digest: await manifestDigest(invalid as typeof body) })).not.toEqual([]);
    }
  });
});

describe("record codec", () => {
  it("keeps dates and bytes across JSON and validates their wire format", () => {
    const blob = {
      kind: "draft",
      accountId: "a1",
      blobId: "b1",
      data: Uint8Array.of(255, 0),
      revision: 11,
      updatedDay: day,
    } satisfies ArchiveRecords["blob"];
    const administrator = { accountId: "a1", setupPending: true, setupExpiresAt: new Date("2026-11-01T12:00:00.000Z") };
    expect(encodeRecord(blob)).toEqual({ ...blob, data: "_wA" });
    expect(decodeRecord("blob", encodeRecord(blob))).toEqual(blob);
    expect(decodeRecord("administrator", encodeRecord(administrator))).toEqual(administrator);
    expect(() => decodeRecord("blob", { ...blob, data: "_wA=" })).toThrow();
    expect(() => decodeRecord("blob", { ...blob, data: "_wA", updatedDay: "2026-11-31" })).toThrow();
    expect(() => decodeRecord("administrator", { ...administrator, setupExpiresAt: day })).toThrow();
  });
});

async function logRecord(
  seq: number,
  previous: Uint8Array,
  kind: ArchiveRecords["log"]["kind"],
  body: Record<string, unknown> = {},
): Promise<ArchiveRecords["log"]> {
  const payload = canonicalize({ kind, petitionId: null, day, data: body });
  const entryHash = await chainHash(LABELS.transparencyLog, previous, utf8(payload));
  return { seq, day, kind, petitionId: null, payload, entryHash };
}

const group: ArchiveRecords["group"] = {
  groupId: "members",
  family: "members",
  generation: 1,
  openedAt: new Date("2026-11-01"),
  overlapUntil: null,
  closeAtSize: null,
  closedAt: null,
  startedBy: null,
  evidence: null,
};
const groupChange: ArchiveRecords["groupChange"] = {
  groupId: "members",
  batchNo: 1,
  root: "1",
  size: 1,
  slotNo: 100,
  slotMinutes: 10,
  added: ["1"],
  logged: true,
};
const account = { id: "a1", userHandle: Uint8Array.of(1), createdDay: day };
const removedPetition: ArchiveRecords["petition"] = {
  id: "p1",
  slug: "petition",
  state: "open",
  publishedOn: day,
  closesOn: day,
  extended: false,
  closedOn: null,
  deliveredOn: null,
  admittedOn: null,
  adhesionEndsOn: null,
  archivedOn: null,
  purgedOn: null,
  removedOn: day,
  goals: { milestones: [] },
  privateKeyWraps: [],
  reviewedCount: null,
  version: { document: null, publishEvidence: "{}", day },
  erased: {
    currentVersionHash: new Uint8Array(32),
    authorAccountId: account.id,
    petitionPublicKey: Uint8Array.of(2),
    eligibleGroup: group.groupId,
    guestSignatures: false,
    locale: "en",
    adhesionDays: 0,
    reopenAllowed: false,
  },
};

describe("coherence checker", () => {
  it("accepts a chained transparency log and finds gaps, broken links and disagreeing payloads", async () => {
    const first = await logRecord(1, GENESIS_HASH, "limits");
    const second = await logRecord(2, first.entryHash, "limits");
    for (const [entry, expected] of [
      [second, []],
      [{ ...second, seq: 3 }, [expect.stringContaining("gap")]],
      [{ ...second, entryHash: first.entryHash }, [expect.stringContaining("does not chain")]],
      [{ ...second, kind: "publish" as const }, [expect.stringContaining("disagrees with its payload")]],
    ] as const) {
      const checker = new ArchiveChecker();
      await checker.record("log", first);
      await checker.record("log", entry);
      expect(checker.finish()).toEqual(expected);
    }
  });

  it("checks each retired log as a chain of its own, and that the log starts by naming the last one's head", async () => {
    const retired = [
      { generation: 1, ...(await logRecord(1, GENESIS_HASH, "limits")) },
      { generation: 2, ...(await logRecord(1, GENESIS_HASH, "limits")) },
    ];
    retired.push({ generation: 2, ...(await logRecord(2, retired[1]!.entryHash, "limits")) });
    const head = retired[2]!;
    const restart = (data: Record<string, unknown>) =>
      logRecord(1, GENESIS_HASH, "recovered", { previousHead: toHex(head.entryHash), previousSeq: 2, ...data });
    const check = async (log: ArchiveRecords["log"][], retiredLog = retired) => {
      const checker = new ArchiveChecker();
      for (const record of retiredLog) await checker.record("retiredLog", record);
      for (const record of log) await checker.record("log", record);
      return checker.finish();
    };
    expect(await check([await restart({ retiredGeneration: 2 })])).toEqual([]);
    const unnamed = "log: the log does not start with an entry naming the last entry of retired log 2";
    expect(await check([await logRecord(1, GENESIS_HASH, "limits")])).toEqual([unnamed]);
    expect(await check([])).toEqual([unnamed]);
    expect(await check([await restart({ retiredGeneration: 1 })])).toEqual([
      "log: entry 1 does not name the last entry of the latest retired log",
      unnamed,
    ]);
    // Each generation chains from the genesis hash, and each follows the one before it.
    expect(await check([await restart({ retiredGeneration: 2 })], [retired[0]!, { ...head, generation: 3 }])).toEqual([
      "retiredLog: the retired logs have a gap at 3",
      "retiredLog: the log has a gap at 2",
      "retiredLog: entry 2 does not chain",
      "log: entry 1 does not name the last entry of the latest retired log",
      "log: the log does not start with an entry naming the last entry of retired log 3",
    ]);
  });

  it("finds an epoch whose window or anonymity floor differs from its announcement, or that appears twice", async () => {
    const check = async (...records: ArchiveRecords["ticketEpoch"][]) => {
      const checker = new ArchiveChecker();
      let previous: Uint8Array = GENESIS_HASH;
      let seq = 0;
      for (const { kind, data } of await keyAnnouncements(epoch)) {
        const entry = await logRecord(++seq, previous, kind, data as unknown as Record<string, unknown>);
        await checker.record("log", entry);
        previous = entry.entryHash;
      }
      for (const record of records) await checker.record("ticketEpoch", record);
      return checker.finish().filter((finding) => finding.startsWith("ticketEpoch"));
    };
    expect(await check(epoch)).toEqual([]);
    expect(await check({ ...epoch, redeemUntil: new Date("2026-12-11T00:00:00.000Z") })).not.toEqual([]);
    expect(await check({ ...epoch, protocol: { ...epoch.protocol, anonymityFloor: 1 } })).not.toEqual([]);
    expect(await check(epoch, epoch)).toEqual([`ticketEpoch: ticket epoch ${day} appears more than once`]);
  });

  it("keeps a chained log entry it cannot read apart from the findings, and reads nothing from it", async () => {
    // The ticket key announcement places its values at the top level of the payload.
    const publicKeyHash = toHex(await sha256(epoch.keys.ticket.publicKeySpki));
    const payload = canonicalize({ kind: "ticket-key", petitionId: null, day, epochId: day, publicKeyHash });
    const entryHash = await chainHash(LABELS.transparencyLog, GENESIS_HASH, utf8(payload));
    const unread = { seq: 1, day, kind: "ticket-key" as const, petitionId: null, payload, entryHash };
    const checker = new ArchiveChecker();
    await checker.record("log", unread);
    await checker.record("log", await logRecord(2, entryHash, "limits"));
    // Neither its outer row nor its values are read: the key does not count as announced.
    await checker.record("ticketEpoch", epoch);
    expect(checker.unreadable).toEqual([1]);
    expect(checker.finish()).toContain(
      `ticketEpoch: epoch ${day} differs from its ticket-key announcement in the transparency log`,
    );

    // A queued entry is not chained: one it cannot read is a finding.
    const queued = new ArchiveChecker();
    await queued.record("queuedLog", {
      id: "q",
      slotNo: 1,
      slotMinutes: 15,
      day,
      kind: "limits",
      petitionId: null,
      payload,
    });
    expect(queued.unreadable).toEqual([]);
    expect(queued.finish()).toEqual([expect.stringContaining("disagrees with its payload")]);
  });

  it("reads an entry of an unknown kind as unreadable, and a relabelled entry as a finding", async () => {
    const entry = async (kind: string, outer: string) => {
      const payload = canonicalize({ kind, petitionId: null, day, data: {} });
      const entryHash = await chainHash(LABELS.transparencyLog, GENESIS_HASH, utf8(payload));
      return { seq: 1, day, kind: outer, petitionId: null, payload, entryHash } as ArchiveRecords["log"];
    };
    const later = new ArchiveChecker();
    await later.record("log", await entry("added-later", "added-later"));
    expect(later.unreadable).toEqual([1]);
    expect(later.finish()).toEqual([]);

    const relabelled = new ArchiveChecker();
    await relabelled.record("log", await entry("added-later", "limits"));
    expect(relabelled.unreadable).toEqual([]);
    expect(relabelled.finish()).toEqual([expect.stringContaining("disagrees with its payload")]);
  });

  it("checks incremental roots against both archived values and transparency announcements", async () => {
    const operationsHash = await groupOperationsHash([{ ...groupChange, added: groupChange.added }]);
    const body = {
      groupId: group.groupId,
      slot: groupChange.slotNo,
      slotMinutes: groupChange.slotMinutes,
      firstBatch: 1,
      lastBatch: 1,
      previousRoot: "0",
      operationsHash,
      finalRoot: "1",
      size: 1,
    };
    for (const [change, announcement, expected] of [
      [groupChange, body, []],
      [
        groupChange,
        { ...body, operationsHash: "wrong" },
        [expect.stringContaining("disagrees with its group-roots announcement")],
      ],
      [
        { ...groupChange, root: "2" },
        body,
        [expect.stringContaining("root or size disagrees"), expect.stringContaining("without matching roots")],
      ],
    ] as const) {
      const checker = new ArchiveChecker();
      await checker.record("log", await logRecord(1, GENESIS_HASH, "group-roots", announcement));
      await checker.record("group", group);
      await checker.record("groupChange", change);
      expect(checker.finish()).toEqual(expected);
    }
  });

  it("finds broken references and wraps naming credentials the account lacks", async () => {
    const checker = new ArchiveChecker();
    await checker.record("account", account);
    await checker.record("credential", {
      accountId: "ghost",
      id: "c2",
      publicKey: Uint8Array.of(2),
      counter: 0,
      transports: [],
      prfCapable: false,
      createdDay: day,
    });
    await checker.record("keyring", {
      accountId: "a1",
      encryptedKeyring: Uint8Array.of(1),
      passkeyWraps: { c9: "z" },
      recovery: { wrap: "y", publicKey: Uint8Array.of(3) },
      writePublicKey: Uint8Array.of(4),
      updatedDay: day,
      revision: 1,
    });
    await checker.record("profile", {
      accountId: "ghost",
      handle: "someone",
      displayName: "Someone",
      bio: "",
      website: "",
      contactRelay: false,
      memberSince: day,
    });
    await checker.record("petition", {
      ...removedPetition,
      erased: { ...removedPetition.erased!, authorAccountId: "ghost" },
    });
    await checker.record("withdrawalNotice", {
      id: "w1",
      petitionId: "nope",
      sealedStatement: Uint8Array.of(1),
      exportNo: null,
      receivedDay: day,
      slotNo: 1,
      slotMinutes: 15,
    });
    await checker.record("groupChange", groupChange);
    await checker.record("spentTicket", { epochId: "e", ticketHash: new Uint8Array(32) });
    const findings = checker.finish().join("\n");
    for (const expected of [
      "credential of unknown account",
      "a wrap names a credential the account does not have",
      "record of unknown account",
      "petition of an unknown author",
      "record of unknown petition",
      "root of unknown group",
      "unknown ticket epoch",
      "removal day disagrees with its removal record",
    ])
      expect(findings).toContain(expected);
  });

  it("reports a wrong revision and identifies the record affected by the incomplete moderation fold", async () => {
    const callback = vi.fn();
    const checker = new ArchiveChecker({ onFinding: callback });
    await checker.record("account", account);
    await checker.record("petition", removedPetition);
    await checker.record("removal", { petitionId: "p1", removalId: "remove1", day });
    await checker.record("moderationAction", {
      id: "action1",
      petitionId: "p1",
      action: "remove",
      category: null,
      policyVersion: "1",
      note: "",
      actor: "person",
      credentialId: "c1",
      evidence: "{}",
      revision: 2,
      day,
      nonceHash: null,
      requestHash: null,
    });
    expect(checker.finish()).toEqual([
      // A removed petition is still held to its public publish entry, which this one lacks.
      "petition: publication is logged 0 times",
      expect.stringContaining("does not apply at revision 2"),
      expect.stringContaining("removal day disagrees with the moderation fold"),
    ]);
    expect(callback).toHaveBeenCalledWith("moderationAction", 1, expect.any(String));
    expect(callback).toHaveBeenCalledWith("petition", 1, expect.any(String));
  });

  it("keeps a retrieval's resume token and its expiry together, as expiry clears them", () => {
    const retrieval: ArchiveRecords["retrieval"] = {
      petitionId: "p1",
      exportNo: 1,
      kind: "full",
      submissionCount: 1,
      noticeCount: 0,
      comparisonCount: 0,
      authorAssertion: "{}",
      resumeTokenHash: null,
      resumeExpires: null,
      day,
    };
    expect(deriveRetrieval(retrieval)).toMatchObject({ resumeTokenHash: null, resumeExpires: null });
    const set = { ...retrieval, resumeTokenHash: Uint8Array.of(1), resumeExpires: new Date(0) };
    expect(deriveRetrieval(set)).toMatchObject({ resumeExpires: new Date(0) });
    expect(() => deriveRetrieval({ ...set, resumeExpires: null })).toThrow(/only half/);
    expect(() => deriveRetrieval({ ...set, resumeTokenHash: null })).toThrow(/only half/);
  });

  it("keeps export numbers to the petition's retrievals", async () => {
    const callback = vi.fn();
    const checker = new ArchiveChecker({ onFinding: callback });
    await checker.record("account", account);
    await checker.record("petition", removedPetition);
    const notice: ArchiveRecords["withdrawalNotice"] = {
      id: "w1",
      petitionId: "p1",
      sealedStatement: null,
      exportNo: 1,
      receivedDay: day,
      slotNo: 3,
      slotMinutes: 15,
    };
    const submission: ArchiveRecords["submission"] = {
      petitionId: "p1",
      id: "s1",
      versionHash: new Uint8Array(32),
      ciphertext: null,
      sealedStatement: null,
      submissionHash: new Uint8Array(32),
      exportNo: 2,
      receivedDay: day,
    };
    await checker.record("submission", submission);
    await checker.record("withdrawalNotice", notice);
    await checker.record("retrieval", {
      petitionId: "p1",
      exportNo: 1,
      kind: "full",
      submissionCount: 0,
      noticeCount: 1,
      comparisonCount: 0,
      authorAssertion: "{}",
      resumeTokenHash: null,
      resumeExpires: null,
      day,
    });
    const findings = checker.finish();
    expect(findings).toContain("submission: stamped with export 2, which its petition has no retrieval for");
    expect(findings.join("\n")).not.toMatch(/withdrawalNotice: stamped/);
    expect(callback).toHaveBeenCalledWith("submission", 1, expect.stringContaining("export 2"));
  });

  it("flags counts that differ from the manifest", async () => {
    const checker = new ArchiveChecker();
    await checker.record("account", account);
    checker.compareManifest(await manifest());
    expect(checker.findings.join()).toContain("has 1 records, the manifest says 0");
  });

  it("flags a manifest copy of the epochs' public keys that disagrees with the ticketEpoch records", async () => {
    expect(archivedEpochKeys(epoch)).toEqual(epochKeys);
    const copyFindings = async (copy: ArchiveManifest["epochKeys"]) => {
      const checker = new ArchiveChecker();
      await checker.record("ticketEpoch", epoch);
      checker.compareManifest({
        ...(await manifest()),
        records: { ...entries, ticketEpoch: { ...entries.ticketEpoch, count: 1 } },
        epochKeys: copy,
      });
      return checker.findings.filter((finding) => finding.includes("manifest's copy"));
    };
    expect(await copyFindings([epochKeys])).toEqual([]);
    expect(await copyFindings([])).toEqual([
      `ticketEpoch: the manifest's copy of epoch ${day}'s public keys is missing`,
    ]);
    expect(await copyFindings([epochKeys, { ...epochKeys, epochId: "2026-11-08" }])).toEqual([
      "ticketEpoch: the manifest's copy of epoch 2026-11-08's public keys has no record",
    ]);
    expect(await copyFindings([{ ...epochKeys, publicKeys: { ...epochKeys.publicKeys, guest: "BQ" } }])).toEqual([
      `ticketEpoch: the manifest's copy of epoch ${day}'s public keys differs from its record`,
    ]);
  });
});
