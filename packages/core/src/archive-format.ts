// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Instance archive inventory, manifest contract and validation; no storage or network access. */
import { canonicalize, HEX_256, isObject, sha256, toHex, utf8 } from "@petitions/crypto";
import { KEY_PURPOSES, type KeyPurpose } from "./key-purposes.ts";

export const ARCHIVE_FORMAT = "petitions-instance-archive";
export const ARCHIVE_VERSION = 4;

/** Domain records in restore order. */
export const ARCHIVE_KINDS = [
  "retiredLog",
  "log",
  "queuedLog",
  "account",
  "credential",
  "keyring",
  "profile",
  "blob",
  "administrator",
  "deletedAccount",
  "group",
  "groupChange",
  "pendingCommitment",
  "ticketEpoch",
  "spentTicket",
  "spentAdmission",
  "spentAllowance",
  "petition",
  "petitionChange",
  "removal",
  "moderationAction",
  "limitChange",
  "limits",
  "report",
  "submission",
  "withdrawalNotice",
  "retrieval",
  "signatureLog",
  "queuedSignatureLog",
] as const;

export type ArchiveKind = (typeof ARCHIVE_KINDS)[number];

/** The file holding a core kind's records. */
export const recordFile = (kind: ArchiveKind) => `records/${kind}.ndjson.gz`;

export function isArchiveName(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value) && !["constructor", "prototype"].includes(value);
}

/** Live tables the archive leaves out: derived, short-lived or rebuilt, so an import empties them. */
export const ARCHIVE_RESET_TABLES = [
  "challenges",
  "ticket_issuance_cache",
  "email_queue",
  "budgets",
  "admission_upgrades",
  "explore_snapshot",
  "submissions_log_days",
  "publication_state",
  "attestation_statements",
  // Copies the author can make again; their files in the list store are not in the archive either.
  "shared_lists",
] as const;

/** What the archive says it left out, so a reader knows the omission is on purpose. */
export const ARCHIVE_EXCLUDED: readonly string[] = [
  ...ARCHIVE_RESET_TABLES,
  "public read schema",
  "intake_*",
  "scratch_*",
  "SERVER_SECRET",
  "config",
];

export interface ArchiveRecordEntry {
  file: string;
  count: number;
  bytes: number;
  sha256: string;
}

/** A table copied as PostgreSQL holds it (`raw/<table>.ndjson.gz`, one `row_to_json` text per line). */
export interface ArchiveRawEntry extends ArchiveRecordEntry {
  /** The table's columns in order, each with its PostgreSQL type. */
  columns: { name: string; type: string }[];
}

/** What an export problem is about: a record kind, an unloaded module, a table no part carries, or a step. */
export const PROBLEM_SCOPES = ["kind", "module", "table", "step"] as const;

/** Something the export could not save. It went on with the rest; what it could not read is in `raw`. */
export interface ArchiveProblem {
  scope: (typeof PROBLEM_SCOPES)[number];
  /** Which one: the kind (`<kind>`, `<module>/<kind>`), the module's URL, the table or the step. */
  part: string;
  reason: string;
  /** For a record kind that stopped part way: the records its file holds, those read before it stopped. */
  written?: number;
  /** For a record kind: how many of its rows were left out for this reason. */
  skipped?: number;
}

/** A ticket epoch's public keys (base64url SPKI) by purpose: public halves only. */
export interface ArchiveEpochKeys {
  epochId: string;
  publicKeys: Record<KeyPurpose, string>;
}

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  createdAt: string;
  /** The migrations installed at export time, for provenance; empty when the export could not read them. */
  migrations: string[];
  records: Record<ArchiveKind, ArchiveRecordEntry>;
  plugins: Record<string, Record<string, ArchiveRecordEntry>>;
  blobRevision: number;
  /**
   * A copy of every ticket epoch's public keys, equal to the ticketEpoch records. Recovery rebuilds a lost
   * epoch from it and the log's announcements, which hold only the keys' hashes.
   */
  epochKeys: ArchiveEpochKeys[];
  excluded: string[];
  /** A keyed fingerprint of SERVER_SECRET (never the secret): null when the exporter had none. */
  serverSecretFingerprint: string | null;
  /** The release that exported the archive (`PETITIONS_RELEASE`); absent when it was not named. */
  release?: string;
  /** What the export could not save; an import without `--recover` refuses an archive that lists any. */
  problems?: ArchiveProblem[];
  /** Tables copied as they are, by name: no record carries them, and import does not restore them. */
  raw?: Record<string, ArchiveRawEntry>;
  /** SHA-256 of the canonical manifest without this field. */
  digest: string;
}

export const manifestDigest = async (manifest: Omit<ArchiveManifest, "digest">): Promise<string> =>
  toHex(await sha256(utf8(canonicalize(manifest))));

export async function sealManifest(manifest: Omit<ArchiveManifest, "digest">): Promise<ArchiveManifest> {
  return { ...manifest, digest: await manifestDigest(manifest) };
}

/** Structural and digest check of a parsed manifest; returns the findings (empty when sound). */
export async function checkManifest(value: unknown): Promise<string[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["manifest is not an object"];
  const manifest = value as Partial<ArchiveManifest>;
  if (manifest.format !== ARCHIVE_FORMAT) return ["not an instance archive (format)"];
  if (manifest.version !== ARCHIVE_VERSION)
    return [
      `archive format version ${String(manifest.version)} is not supported (this build reads ${ARCHIVE_VERSION})`,
    ];
  const findings: string[] = [];
  const { digest, ...rest } = manifest as ArchiveManifest;
  if (digest !== (await manifestDigest(rest))) findings.push("manifest digest does not match its content");
  if (
    !Array.isArray(manifest.migrations) ||
    !manifest.migrations.every((name) => typeof name === "string" && /^[0-9]+_[a-z0-9_]+\.sql$/.test(name)) ||
    new Set(manifest.migrations).size !== manifest.migrations.length
  )
    findings.push("manifest lists its migrations malformed");
  if (typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt)))
    findings.push("manifest has no valid creation time");
  if (
    manifest.serverSecretFingerprint !== null &&
    (typeof manifest.serverSecretFingerprint !== "string" || !HEX_256.test(manifest.serverSecretFingerprint))
  )
    findings.push("manifest has no valid server secret fingerprint");
  if (!Array.isArray(manifest.excluded) || !manifest.excluded.every((name) => typeof name === "string"))
    findings.push("manifest lists no exclusions");
  if (
    typeof manifest.blobRevision !== "number" ||
    !Number.isSafeInteger(manifest.blobRevision) ||
    manifest.blobRevision < 0
  )
    findings.push("manifest has no valid blob revision");
  if (
    !Array.isArray(manifest.epochKeys) ||
    !manifest.epochKeys.every(validEpochKeys) ||
    new Set(manifest.epochKeys.map(({ epochId }) => epochId)).size !== manifest.epochKeys.length
  )
    findings.push("manifest has no valid copy of the ticket epochs' public keys");
  if (!isObject(manifest.records)) {
    findings.push("manifest records is not an object");
  } else {
    for (const kind of ARCHIVE_KINDS)
      if (!validEntry(manifest.records[kind], recordFile(kind)))
        findings.push(`record kind ${kind} is missing or malformed in the manifest`);
    for (const kind of Object.keys(manifest.records))
      if (!(ARCHIVE_KINDS as readonly string[]).includes(kind))
        findings.push(`unknown record kind ${kind} in the manifest`);
  }
  if (!isObject(manifest.plugins)) {
    findings.push("manifest plugins is not an object");
  } else {
    for (const [pluginId, entries] of Object.entries(manifest.plugins)) {
      if (!isArchiveName(pluginId) || !isObject(entries)) {
        findings.push(`malformed plugin ${pluginId} in the manifest`);
        continue;
      }
      for (const [kind, entry] of Object.entries(entries))
        if (!isArchiveName(kind) || !validEntry(entry, `records/plugins/${pluginId}/${kind}.ndjson.gz`))
          findings.push(`malformed record kind ${kind} for plugin ${pluginId} in the manifest`);
    }
  }
  if (manifest.release !== undefined && typeof manifest.release !== "string")
    findings.push("manifest has no valid release");
  if (manifest.problems !== undefined && !(Array.isArray(manifest.problems) && manifest.problems.every(validProblem)))
    findings.push("manifest lists its problems malformed");
  if (
    manifest.raw !== undefined &&
    !(
      isObject(manifest.raw) &&
      Object.entries(manifest.raw).every(
        ([table, entry]) => validEntry(entry, `raw/${table}.ndjson.gz`) && validColumns(entry.columns),
      )
    )
  )
    findings.push("manifest lists its raw tables malformed");
  return findings;
}

function validEpochKeys(value: unknown): boolean {
  if (!isObject(value) || Object.keys(value).length !== 2 || typeof value["epochId"] !== "string") return false;
  const keys = value["publicKeys"];
  return (
    isObject(keys) &&
    Object.keys(keys).length === KEY_PURPOSES.length &&
    KEY_PURPOSES.every((purpose) => typeof keys[purpose] === "string" && /^[A-Za-z0-9_-]+$/.test(keys[purpose]))
  );
}

function validEntry(value: unknown, path: string): boolean {
  return (
    isObject(value) &&
    value["file"] === path &&
    typeof value["count"] === "number" &&
    Number.isSafeInteger(value["count"]) &&
    value["count"] >= 0 &&
    typeof value["bytes"] === "number" &&
    Number.isSafeInteger(value["bytes"]) &&
    value["bytes"] >= 0 &&
    typeof value["sha256"] === "string" &&
    HEX_256.test(value["sha256"])
  );
}

function validProblem(value: unknown): boolean {
  return (
    isObject(value) &&
    PROBLEM_SCOPES.includes(value["scope"] as ArchiveProblem["scope"]) &&
    typeof value["part"] === "string" &&
    typeof value["reason"] === "string" &&
    ["written", "skipped"].every((count) => value[count] === undefined || Number.isSafeInteger(value[count]))
  );
}

function validColumns(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (column) => isObject(column) && typeof column["name"] === "string" && typeof column["type"] === "string",
    )
  );
}
