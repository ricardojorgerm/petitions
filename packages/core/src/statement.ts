// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sealed statements: what the site, after its checks, or the author at publication, tells the author about one
 * signature or one withdrawal, sealed to the petition key. Every statement is a sealed-forms record
 * `{ v: 1, versionHash, fields: { _version, _kind, _signer, _data } }` under one label, so a signature's statement and
 * a withdrawal's share one shape, seal and opener. Keys starting with `_` are the app's mark for values it writes
 * itself.
 *
 * Anyone with the public key can seal a statement, so the author's browser takes none of its labels on trust: it
 * expects the kind from the table it read, and a signer must agree with the evidence and with the `_signer` the
 * signer's own browser sealed into the record, which the site cannot alter.
 */
import { fromBase64Url, GUEST_SECRET_BYTES, LABELS, sealRecord, toHex } from "@petitions/crypto";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import { SEALED_VERSION, SEALED_VERSION_ID } from "./field-model.ts";

export type StatementKind = "signature" | "withdrawal";

/**
 * A member's proof as a statement holds it: the library's proof without its `message` and `scope`, which the
 * author's browser recomputes before verifying it (a signature's message from the version, the row's record and the
 * ticket token; a withdrawal's from the petition, the version and the challenge; the signing scope for both).
 */
export type BoundProof = { kind: "semaphore" } & Omit<SemaphoreProof, "message" | "scope">;

/**
 * What a statement carries as its proof, by kind: a member's Semaphore proof; the author's nullifier, vouched for by
 * the publication evidence; nothing, for a guest's signature (its handle is the record's guest tag); a guest
 * withdrawal's secret, which hashes to that tag.
 */
export type StatementProof =
  BoundProof | { kind: "publication"; nullifier: string } | { kind: "none" } | { kind: "secret"; secret: string };

export type ProofKind = StatementProof["kind"];
type ProofOf<Kind extends ProofKind> = Extract<StatementProof, { kind: Kind }>;

/** A member's proof in its statement form. */
export const boundProof = ({ merkleTreeRoot, merkleTreeDepth, nullifier, points }: SemaphoreProof): BoundProof => ({
  kind: "semaphore",
  merkleTreeRoot,
  merkleTreeDepth,
  nullifier,
  points: [...points] as SemaphoreProof["points"],
});

/** A field element in its one decimal spelling, as a proof writes it (no leading zeros, at most 78 digits). */
export const isCanonicalDecimal = (value: unknown) =>
  typeof value === "string" && /^(?:0|[1-9][0-9]{0,77})$/.test(value);

/** Base64url of exactly `length` bytes, in its one spelling. */
export const isBase64UrlOf = (length: number) => (value: unknown) => {
  if (typeof value !== "string" || value.length !== Math.ceil((length * 4) / 3)) return false;
  try {
    return fromBase64Url(value).length === length;
  } catch {
    return false;
  }
};

type Check = (value: unknown) => boolean;

/** Every field of each proof kind besides `kind`, with its check. */
const PROOF_FIELDS: { [Kind in ProofKind]: Record<string, Check> } = {
  semaphore: {
    merkleTreeRoot: isCanonicalDecimal,
    // A depth the verifier takes.
    merkleTreeDepth: (value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 32,
    nullifier: isCanonicalDecimal,
    points: (value) => Array.isArray(value) && value.length === 8 && value.every(isCanonicalDecimal),
  },
  publication: { nullifier: isCanonicalDecimal },
  none: {},
  // Built when checked, so the table has no call to keep in a bundle that does not read statements.
  secret: { secret: (value) => isBase64UrlOf(GUEST_SECRET_BYTES)(value) },
};

/**
 * The shape check of the proof kind `kind`, reused by the decoder: a proof of that kind, exactly (its `kind` and its
 * fields, nothing more), checked field by field. Whether a Semaphore proof verifies, or a secret hashes to the
 * record's tag, is the reader's check.
 */
export const isProof =
  <Kind extends ProofKind>(kind: Kind) =>
  (value: unknown): value is ProofOf<Kind> => {
    // Own keys only (anything but an object has no `kind`); a missing field fails its check, so as many keys as
    // checks means exactly these.
    const { kind: label, ...fields } = Object(value) as Record<string, unknown>;
    const checks = PROOF_FIELDS[kind];
    return (
      label === kind &&
      Object.keys(fields).length === Object.keys(checks).length &&
      Object.entries(checks).every(([key, check]) => check(fields[key]))
    );
  };

/**
 * `ciphertextHash` names the row's record, so a statement cannot be moved to another row. A member's signature
 * carries its ticket's token (base64url), which its proof's message binds with the version and the record. Each
 * kind and signer takes exactly one kind of proof.
 */
export type Statement =
  | {
      kind: "signature";
      signer: "member";
      data: { ciphertextHash: string; ticketToken: string; proof: ProofOf<"semaphore"> };
    }
  | { kind: "signature"; signer: "author"; data: { ciphertextHash: string; proof: ProofOf<"publication"> } }
  | { kind: "signature"; signer: "guest"; data: { ciphertextHash: string; proof: ProofOf<"none"> } }
  | { kind: "withdrawal"; signer: "member"; data: { challenge: string; proof: ProofOf<"semaphore"> } }
  | { kind: "withdrawal"; signer: "guest"; data: { proof: ProofOf<"secret"> } };

export type SignatureStatement = Extract<Statement, { kind: "signature" }>;
export type WithdrawalStatement = Extract<Statement, { kind: "withdrawal" }>;

/** `HPKE.Seal(petitionPub, info = L(seal-statement), aad = versionHash, pad256(JCS(record)))`. */
export function sealStatement(
  petitionPublicKey: Uint8Array,
  versionHash: Uint8Array,
  statement: Statement,
): Promise<Uint8Array> {
  return sealRecord(
    petitionPublicKey,
    {
      v: 1,
      versionHash: toHex(versionHash),
      fields: {
        [SEALED_VERSION_ID]: SEALED_VERSION,
        _kind: statement.kind,
        _signer: statement.signer,
        _data: statement.data,
      },
    },
    LABELS.sealStatement,
  );
}
