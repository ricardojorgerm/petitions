// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

// Pinned protocol vectors shared by protocol.test.ts and generate-vectors.ts.
import {
  LABELS,
  chainHash,
  ciphertextHash,
  computeUndertakingHash,
  computeVersionHash,
  deriveAccountId,
  deriveAdmissionToken,
  deriveTicketTokenV2,
  exportChallenge,
  formatReferenceCode,
  guestWithdrawalTag,
  label,
  lifecycleChallenge,
  loginChallenge,
  prfSalt,
  publishChallenge,
  reviewedCountChallenge,
  signingMessage,
  signingScope,
  submissionHash,
  toHex,
  utf8,
  withdrawalMessage,
  GENESIS_HASH,
} from "../src/index.ts";

const bytes32 = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

/** Pinned protocol derivations: any change here is a protocol version change. */
export async function computeProtocolVectors(): Promise<Record<string, string>> {
  const versionHash = await computeVersionHash({
    petitionId: "p1",
    title: "Título",
  });
  return {
    label: label("x", 2),
    prfSalt: toHex(await prfSalt()),
    accountId: await deriveAccountId(bytes32(1)),
    versionHash: toHex(versionHash),
    undertakingHash: toHex(await computeUndertakingHash("pt-1", "texto")),
    publish: toHex(await publishChallenge(versionHash, bytes32(2), bytes32(3), bytes32(4))),
    token: toHex(await deriveTicketTokenV2({ epochId: "e1", salt: bytes32(8) })),
    admission: toHex(await deriveAdmissionToken({ epochId: "e1", commitment: "12345", salt: bytes32(8) })),
    scope: toHex(await signingScope("p1")),
    message: toHex(await signingMessage(versionHash, bytes32(7), bytes32(9))),
    withdraw: toHex(await withdrawalMessage("p1", versionHash, bytes32(10))),
    guestWithdraw: toHex(await guestWithdrawalTag("p1", new Uint8Array(16).fill(16))),
    export: toHex(await exportChallenge("p1", versionHash, 3, "full", bytes32(11))),
    lifecycle: toHex(await lifecycleChallenge("p1", "extend", { closesOn: "2026-12-01" }, bytes32(12))),
    reviewed: toHex(await reviewedCountChallenge("p1", versionHash, { count: 5 }, bytes32(13))),
    login: toHex(await loginChallenge(bytes32(14))),
    submission: toHex(await submissionHash({ a: 1 })),
    chain: toHex(await chainHash(LABELS.submissionsLog, GENESIS_HASH, bytes32(15))),
    reference: formatReferenceCode(await ciphertextHash(utf8("ct"))),
  };
}
