// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTicketEpochs, runGroupBatch } from "@petitions/core";
import { openSignerRecord } from "../src/protocol/record.ts";
import { openStatement } from "../src/protocol/statement.ts";
import { createHarness, type TestHarness, logged } from "@petitions/test-helpers/integration/harness";
import {
  nextBatch,
  publish,
  registerMember,
  retrieve,
  sign,
  withdraw,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";

describe("protocol flow: publish, sign, repeat, withdraw, retrieve", () => {
  let harness: TestHarness;
  let author: Member;
  let alice: Member;
  let bruno: Member;
  let petition: PublishedPetition;
  const nullifiersSeen: string[] = [];

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    alice = await registerMember(harness);
    bruno = await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    const roots = await runGroupBatch(harness.context);
    await harness.closeSlot(); // logged, so the members count toward the floor
    expect(roots).toHaveLength(1);
    expect(roots[0]!.size).toBe(4);
  });
  afterAll(() => harness.close());

  it("publishing records the author's signature as the first one (count = 1)", async () => {
    petition = await publish(harness, author);
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(1);
    const stored = await harness.context.storage.getPetition(petition.petitionId);
    expect(stored?.state).toBe("open");
    expect(stored?.currentVersionHash).toEqual(petition.versionHash);
  });

  it("first and repeat submissions from one identity are both accepted and counted", async () => {
    expect(await sign(harness, alice, petition, { fullName: "Alice Silva" })).toEqual({ ok: true, value: undefined });
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(2);
    expect(await sign(harness, alice, petition, { fullName: "Alice M. Silva" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(3);
    expect(await sign(harness, bruno, petition, { fullName: "Bruno Costa" })).toEqual({ ok: true, value: undefined });
    expect(await sign(harness, author, petition, { fullName: "Ricardo Autor" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(5);
  });

  it("withdrawal returns the same result whether or not the identity signed", async () => {
    const stranger = await registerMember(harness);
    await nextBatch(harness);
    const fromSigner = await withdraw(harness, alice, petition);
    const fromStranger = await withdraw(harness, stranger, petition);
    expect(fromSigner.result).toEqual(fromStranger.result);
    expect(fromSigner.result.ok).toBe(true);
    // Both count once their slot has closed.
    expect(await harness.context.storage.countWithdrawalNotices(petition.petitionId, harness.clock.now())).toBe(0);
    await harness.closeSlot();
    expect(await harness.context.storage.countWithdrawalNotices(petition.petitionId, harness.clock.now())).toBe(2);
    nullifiersSeen.push(fromSigner.proof.nullifier, fromStranger.proof.nullifier);
  });

  it("the author retrieves, opens and groups everything in the browser", async () => {
    const contents = await retrieve(harness, author, petition, "full");
    expect(contents.submissions).toHaveLength(5);
    expect(contents.notices).toHaveLength(2);
    // Every row in this flow is a member's or the author's: narrow to those.
    const named = <T extends { signer: string; data: object }>(value: T | "other-version" | undefined) => {
      if (typeof value !== "object" || value.signer === "guest")
        throw new Error("no guest rows or notices in this flow");
      return value as Exclude<T, { signer: "guest" }>;
    };
    const nullifierOf = (statement: (typeof opened)[number]["statement"]) => statement.data.proof.nullifier;
    const opened = await Promise.all(
      contents.submissions.map(async (row) => ({
        record: await openSignerRecord(petition.keys.privateKey, petition.versionHash, row.ciphertext),
        statement: named(
          await openStatement(petition.keys.privateKey, petition.versionHash, row.sealedStatement, "signature"),
        ),
      })),
    );
    const byName = new Map(
      opened.map((item) => [item.record.fields["fullName"] as string, nullifierOf(item.statement)]),
    );
    // Repeat submissions from one identity share a nullifier: "same account" in review.
    expect(byName.get("Alice Silva")).toBe(byName.get("Alice M. Silva"));
    expect(byName.get("Bruno Costa")).not.toBe(byName.get("Alice Silva"));
    // Publication uses a separate identity from ordinary membership signing.
    const authorStatements = opened
      .filter((item) => item.record.fields["fullName"] === "Ricardo Autor")
      .map((item) => item.statement);
    expect(authorStatements).toHaveLength(2);
    expect(nullifierOf(authorStatements[0]!)).not.toBe(nullifierOf(authorStatements[1]!));
    expect(authorStatements.map((statement) => statement.signer).sort()).toEqual(["author", "member"]);

    const notices = await Promise.all(
      contents.notices.map(async (row) =>
        named(await openStatement(petition.keys.privateKey, petition.versionHash, row.sealedStatement, "withdrawal")),
      ),
    );
    expect(notices.map((notice) => notice.data.proof.nullifier)).toContain(byName.get("Alice Silva"));
    nullifiersSeen.push(...opened.map((item) => nullifierOf(item.statement)));
  });

  it("retrieval is logged before it is served; resume fetches add no entries", async () => {
    const retrievals = await harness.context.storage.listRetrievals(petition.petitionId);
    expect(retrievals.map((row) => [row.exportNo, row.kind, row.submissionCount, row.noticeCount])).toEqual([
      [1, "full", 5, 2],
    ]);
    expect(await sign(harness, bruno, petition, { fullName: "Bruno Costa" })).toEqual({ ok: true, value: undefined });
    const supplementary = await retrieve(harness, author, petition, "supplementary");
    // One new row, plus the five earlier ones (marked by their export).
    expect(supplementary.submissions).toHaveLength(6);
    expect(supplementary.submissions.filter((row) => row.exportNo === 2)).toHaveLength(1);
    expect(supplementary.notices).toHaveLength(0);
    const all = await harness.context.storage.listRetrievals(petition.petitionId);
    expect(all.map((row) => [row.exportNo, row.submissionCount, row.comparisonCount])).toEqual([
      [1, 5, 0],
      [2, 1, 5],
    ]);
    await harness.closeSlot();
    const loggedRetrievals = await logged(harness, "retrieval");
    expect(loggedRetrievals).toHaveLength(2);
    for (const data of loggedRetrievals) expect(data).not.toHaveProperty("noticeCount");
  });

  it("the database holds no nullifier, no account link and no signer plaintext", async () => {
    const { sql, schema } = harness.database;
    // The database catalog supplies every table in the test schema.
    const tables = await sql<{ name: string }[]>`select tablename as name from pg_tables where schemaname = ${schema}`;
    const rows = new Map<string, string>();
    for (const { name } of tables) {
      const [dump] = await sql.unsafe<{ text: string }[]>(
        `select coalesce(string_agg(row_to_json(x)::text, ' '), '') as text from ${name} x`,
      );
      rows.set(name, dump!.text);
    }
    const everything = [...rows.values()].join(" ");
    for (const nullifier of new Set(nullifiersSeen)) {
      expect(nullifier.length).toBeGreaterThan(20);
      expect(everything).not.toContain(nullifier);
      expect(everything).not.toContain(BigInt(nullifier).toString(16));
    }
    for (const plaintext of ["Alice Silva", "Bruno Costa"]) expect(everything).not.toContain(plaintext);
    // No low-entropy hashing anywhere: search for H(x) of every personal test value, in hex and base64url.
    const { sha256, toHex, utf8, toBase64Url } = await import("@petitions/crypto");
    for (const value of ["Alice Silva", "Alice M. Silva", "Bruno Costa", "Ricardo Autor", "alice silva"]) {
      const digest = await sha256(utf8(value));
      expect(everything).not.toContain(toHex(digest));
      expect(everything).not.toContain(toBase64Url(digest));
    }
    // Only these tables may contain a signer's account ID.
    const accountTables: Record<string, string> = {
      accounts: "the account itself",
      credentials: "its passkeys",
      keyrings: "its wrapped keys, which only its own browser opens",
    };
    const naming = [...rows].filter(([, text]) => [alice, bruno].some((member) => text.includes(member.accountId)));
    // The check also fails for an unused exemption.
    expect(naming.map(([name]) => name).sort()).toEqual(Object.keys(accountTables).sort());
    const columns = await sql<{ columnName: string }[]>`
      select column_name from information_schema.columns
      where table_schema = ${schema} and table_name = 'submissions'`;
    expect(columns.map((column) => column.columnName).sort()).toEqual(
      [
        "ciphertext",
        "ciphertext_hash",
        "export_no",
        "id",
        "petition_id",
        "received_day",
        "sealed_statement",
        "submission_hash",
        "version_hash",
      ].sort(),
    );
    const ipColumns = await sql`select 1 from information_schema.columns
      where table_schema = ${schema} and (column_name ~ '(^|_)(ip|ips|addr|address|user_agent)(_|$)'
      or data_type in ('inet', 'cidr'))`;
    expect(ipColumns).toHaveLength(0);
  });
});
