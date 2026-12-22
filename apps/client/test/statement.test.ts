// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { sealBytes, LABELS, randomBytes, sealRecord, toBase64Url, toHex } from "@petitions/crypto";
import { generateKeyPair, openRecord } from "@petitions/crypto/open";
import { sealStatement, type Statement, type StatementProof } from "@petitions/core/statement";
import { openStatement } from "../src/protocol/statement.ts";

const hash = "ab".repeat(32);
const proof = {
  kind: "semaphore" as const,
  merkleTreeRoot: "5",
  merkleTreeDepth: 20,
  nullifier: "42",
  points: ["1", "2", "3", "4", "5", "6", "7", "8"] as [string, string, string, string, string, string, string, string],
};
const token = toBase64Url(new Uint8Array(32).fill(3));
/** One proof of each kind, each in its one shape. */
const proofs: Record<StatementProof["kind"], StatementProof> = {
  semaphore: proof,
  publication: { kind: "publication", nullifier: "42" },
  none: { kind: "none" },
  secret: { kind: "secret", secret: toBase64Url(new Uint8Array(16).fill(9)) },
};
const statements: Statement[] = [
  { kind: "signature", signer: "member", data: { ciphertextHash: hash, ticketToken: token, proof } },
  {
    kind: "signature",
    signer: "author",
    data: { ciphertextHash: hash, proof: { kind: "publication", nullifier: "42" } },
  },
  { kind: "signature", signer: "guest", data: { ciphertextHash: hash, proof: { kind: "none" } } },
  { kind: "withdrawal", signer: "member", data: { challenge: toBase64Url(new Uint8Array(32).fill(7)), proof } },
  {
    kind: "withdrawal",
    signer: "guest",
    data: { proof: { kind: "secret", secret: toBase64Url(new Uint8Array(16).fill(9)) } },
  },
];
const other = (kind: Statement["kind"]) => (kind === "signature" ? "withdrawal" : "signature");

describe("sealed statements: one shape per kind and signer, at this release's version, nothing else taken", async () => {
  const keys = await generateKeyPair();
  const versionHash = randomBytes(32);
  /** A statement record with any fields, as anyone holding the public key could seal one. */
  const raw = (fields: Record<string, unknown>) =>
    sealRecord(keys.publicKey, { v: 1, versionHash: toHex(versionHash), fields }, LABELS.sealStatement);
  const open = (sealed: Uint8Array, kind: Statement["kind"]) =>
    openStatement(keys.privateKey, versionHash, sealed, kind);

  for (const statement of statements) {
    const fields = { _version: 1, _kind: statement.kind, _signer: statement.signer, _data: statement.data };
    describe(`${statement.kind} by ${statement.signer}`, () => {
      it("is sealed at this release's version and opens as sealed", async () => {
        const sealed = await sealStatement(keys.publicKey, versionHash, statement);
        expect((await openRecord(keys.privateKey, sealed, LABELS.sealStatement, versionHash)).fields).toEqual(fields);
        expect(await open(sealed, statement.kind)).toEqual(statement);
      });
      it("is refused where the other kind is expected", async () => {
        expect(await open(await raw(fields), other(statement.kind))).toBeUndefined();
        expect(await open(await raw({ ...fields, _kind: other(statement.kind) }), statement.kind)).toBeUndefined();
      });
      it("is refused under another signer's label", async () => {
        for (const signer of ["member", "author", "guest"].filter((signer) => signer !== statement.signer))
          expect(await open(await raw({ ...fields, _signer: signer }), statement.kind)).toBeUndefined();
      });
      it("opens without a key it does not know, in its fields or beside them, and is refused with a key less", async () => {
        const extra = { ...fields, _data: { ...statement.data, extra: "1" }, _day: "2026-11-28" };
        expect(await open(await raw(extra), statement.kind)).toEqual(statement);
        const [first] = Object.keys(statement.data);
        const { [first!]: _dropped, ...fewer } = statement.data as Record<string, unknown>;
        expect(await open(await raw({ ...fields, _data: fewer }), statement.kind)).toBeUndefined();
      });
      it("is another version's without this release's version", async () => {
        const { _version, ...unversioned } = fields;
        for (const version of [2, "1", 0]) {
          const sealed = await raw({ ...fields, _version: version });
          expect(await open(sealed, statement.kind)).toBe("other-version");
        }
        expect(await open(await raw(unversioned), statement.kind)).toBe("other-version");
      });
      it("is refused with any other kind of proof than its one", async () => {
        for (const other of Object.values(proofs).filter(({ kind }) => kind !== statement.data.proof.kind))
          expect(
            await open(await raw({ ...fields, _data: { ...statement.data, proof: other } }), statement.kind),
          ).toBeUndefined();
        for (const kind of ["report", "", undefined])
          expect(
            await open(
              await raw({ ...fields, _data: { ...statement.data, proof: { ...statement.data.proof, kind } } }),
              statement.kind,
            ),
          ).toBeUndefined();
      });
      it("is refused with a proof field more or a proof field less", async () => {
        const withProof = (changed: unknown) => raw({ ...fields, _data: { ...statement.data, proof: changed } });
        expect(await open(await withProof({ ...statement.data.proof, extra: "1" }), statement.kind)).toBeUndefined();
        for (const key of Object.keys(statement.data.proof)) {
          const { [key]: _dropped, ...fewer } = statement.data.proof as Record<string, unknown>;
          expect(await open(await withProof(fewer), statement.kind)).toBeUndefined();
        }
      });
      it("is refused with an unknown kind or signer, or a value out of its format", async () => {
        expect(await open(await raw({ ...fields, _kind: "report" }), statement.kind)).toBeUndefined();
        for (const signer of ["admin", "constructor", "", 1])
          expect(await open(await raw({ ...fields, _signer: signer }), statement.kind)).toBeUndefined();
        for (const key of Object.keys(statement.data))
          for (const value of ["07", "AB".repeat(32), "x", 7, null])
            expect(
              await open(await raw({ ...fields, _data: { ...statement.data, [key]: value } }), statement.kind),
            ).toBeUndefined();
      });
    });
  }

  it("takes a member's proof without its message and scope, each input in its one spelling", async () => {
    const [signature, , , withdrawal] = statements as Extract<Statement, { signer: "member" }>[];
    for (const statement of [signature!, withdrawal!]) {
      const fields = { _version: 1, _kind: statement.kind, _signer: "member" };
      const withProof = (changed: unknown) => raw({ ...fields, _data: { ...statement.data, proof: changed } });
      for (const changed of [
        { ...proof, message: "1", scope: "2" },
        { ...proof, nullifier: "042" },
        { ...proof, merkleTreeRoot: 5 },
        { ...proof, merkleTreeDepth: 33 },
        { ...proof, points: proof.points.slice(1) },
        { ...proof, points: [...proof.points.slice(1), "x"] },
      ])
        expect(await open(await withProof(changed), statement.kind)).toBeUndefined();
    }
  });

  it("refuses a statement far larger than any the site seals, without opening it", async () => {
    const { kind, signer, data } = statements[0]!;
    const fields = { _version: 1, _kind: kind, _signer: signer, _data: data };
    expect(await open(await raw(fields), kind)).toBeDefined();
    expect(await open(await raw({ ...fields, _padding: "x".repeat(20_000) }), kind)).toBeUndefined();
  });

  it("throws only for what does not open, and never for what opens", async () => {
    await expect(open(randomBytes(300), "signature")).rejects.toThrow();
    // Opens, but not a record: no padding, then padded JSON of another envelope.
    expect(
      await open(await sealBytes(keys.publicKey, new Uint8Array([1]), LABELS.sealStatement, versionHash), "signature"),
    ).toBeUndefined();
    for (const fields of [{}, { _kind: "withdrawal" }, { _kind: "withdrawal", _signer: "guest", _data: [] }])
      expect(await open(await raw({ _version: 1, ...fields }), "withdrawal")).toBeUndefined();
  });
});
