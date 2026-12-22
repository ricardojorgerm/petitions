// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Domain separation labels `L(x)` are protocol constants. Changing one changes the protocol version.
 * Never reuse retry-id, ticket, ticket-req, email-rate, rate-limit, attestation-statement, register or moderation.
 */

export const APPLICATION_LABEL_PREFIX = "petitions";

// Pure, so a bundle that uses no label of LABELS drops them all.
/* @__NO_SIDE_EFFECTS__ */
export function label(name: string, version = 1): string {
  return `${APPLICATION_LABEL_PREFIX}/${name}/v${version}`;
}

export const LABELS = {
  account: label("account"),
  prf: label("prf"),
  kek: label("kek"),
  amkWrap: label("amk-wrap"),
  recovery: label("recovery"),
  recoveryAuth: label("recovery-auth"),
  keyringWrite: label("keyring-write"),

  identity: label("identity"),
  petition: label("petition"),
  petitionKeyWrap: label("petition-key-wrap"),
  vault: label("vault"),
  draft: label("draft"),
  holding: label("holding"),
  wallet: label("wallet"),
  publish: label("publish"),
  undertaking: label("undertaking"),
  authorContact: label("author-contact"),
  ticketV2: label("ticket-v2"),
  scopeSign: label("scope-sign"),
  scopeAllowance: label("scope-allowance"),
  messageAllowance: label("msg-allowance"),
  messageSign: label("msg-sign"),
  messageWithdraw: label("msg-withdraw"),
  guestWithdraw: label("guest-withdraw"),
  guestReceipt: label("guest-receipt"),
  scopeReport: label("scope-report"),
  messageReport: label("msg-report"),
  export: label("export"),
  exportPattern: label("export-pattern"),
  lifecycle: label("lifecycle"),
  reviewedCount: label("reviewed-count"),
  moderationBatch: label("moderation-batch"),
  limits: label("limits"),
  renewal: label("renewal"),
  moderationNote: label("moderation-note"),
  groupOperations: label("group-operations"),
  admission: label("admission"),
  groupMigrate: label("group-migrate"),
  sealRecord: label("seal-record"),
  sealStatement: label("seal-statement"),
  submission: label("submission"),
  submissionsLog: label("submissions-log"),
  transparencyLog: label("transparency-log"),
  login: label("login"),
  userHandle: label("user-handle"),
} as const;

/** A shared list's labels, L(shared-list-<part>): apart from LABELS, so a page that shares no list carries none. */
export const sharedListLabel = (part: "name" | "key" | "chunk" | "link") => label(`shared-list-${part}`);

/** The seed labels of a layered key's parts (layered-keys.ts): L(<purpose>-<part>), such as L(keyring-write-es384). */
export const layeredSeedLabels = (purpose: "keyring-write" | "recovery-auth") => (part: string) =>
  label(`${purpose}-${part}`);
