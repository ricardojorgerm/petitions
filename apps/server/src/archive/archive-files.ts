// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What export, import and recovery of an instance archive share: record files with checked hashes, and options. */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import { createGunzip, createGzip } from "node:zlib";
import {
  decodeRecord,
  encodeRecord,
  type ArchiveKind,
  type ArchiveManifest,
  type ArchiveProblem,
  type ArchiveRecordEntry,
} from "@petitions/core/archive";
import type { ServerPlugin } from "../plugins.ts";

/**
 * An archive or a target that must not be imported; `findings` says why, in plain words. `recoverable`: the archive
 * itself is damaged or incoherent, and `--recover` restores the part that verifies.
 */
export class ArchiveRefused extends Error {
  readonly findings: string[];
  readonly recoverable: boolean;
  constructor(message: string, findings: string[] = [], { recoverable = false } = {}) {
    super(message);
    this.findings = findings;
    this.recoverable = recoverable;
  }
}

/** What a recovery keeps that only a rescue option allows, from which each option's `effect` is stated. */
export interface RescueCounts {
  /** Log entries that chain but whose payload this release cannot read. */
  unreadableLog: number;
  /** Entries announcing a group's logged roots again, which the log does not announce readably. */
  groupRoots: number;
  /** Petitions the log does not publish, kept on their authors' own signatures. */
  ownSignature: number;
  /** Ticket epochs the log does not announce, kept on the manifest's copy of their keys. */
  keyCopy: number;
  /** The records the rescues add: the log entries announcing them, and the changes closing the petitions kept. */
  added: number;
  /** Entries of the archive's log that recovery left out, its own or with what they depend on. */
  cutLog: number;
  /** Under `restart`, the entries kept of the archive's log that become a retired log. */
  retired?: number;
}

export interface Rescue {
  effect: (counts: RescueCounts) => string | undefined;
  cost: string;
  /** For an option that acts whenever it is named: whether a refusal offers it. Otherwise, when it keeps something. */
  offered?: (counts: RescueCounts) => boolean;
}

/**
 * Each rescue option keeps, under `--recover`, something strict import refuses, and only when named. `effect` says
 * what it keeps for the counts a recovery found (nothing when it changes nothing); `cost` why it may not be wanted.
 */
export const RESCUES = {
  log: {
    effect: ({ unreadableLog, groupRoots }: RescueCounts) =>
      [
        unreadableLog &&
          `keeps the ${unreadableLog} log entries that chain but that this release cannot read. Nothing is read from them, so a record that needs what they say is left out unless another rescue keeps it`,
        groupRoots &&
          `keeps the membership roots the log does not announce readably, on their members' commitments, and announces them again in ${groupRoots} entries`,
      ]
        .filter(Boolean)
        .join(". ") || undefined,
    cost: "log entries this release cannot read stay in the public log, unread",
  },
  petitions: {
    effect: ({ ownSignature }: RescueCounts) =>
      ownSignature
        ? `keeps ${ownSignature} petitions the log does not publish, on their authors' own signatures. They come back closed, so no one can sign them, and their publication is announced again`
        : undefined,
    cost: "petitions come back closed and are confirmed only by their authors' signatures, not by the public log",
  },
  epochs: {
    effect: ({ keyCopy }: RescueCounts) =>
      keyCopy
        ? `keeps ${keyCopy} ticket weeks the log does not announce, on the archive's copy of their keys. They come back ended, so no ticket of theirs can be spent, and their keys are announced again`
        : undefined,
    cost: "ticket weeks come back ended",
  },
  restart: {
    effect: ({ retired }: RescueCounts) =>
      retired === undefined
        ? undefined
        : `starts a new public log. The ${retired} entries the archive's log keeps become a retired log, served as it is; the new log's first entry names its last, and the entries after it announce again what it announced and what the instance keeps`,
    cost: "the public log starts again: browsers and monitors that checked the old one see a new one, and only its first entry ties it to the old",
    offered: ({ cutLog }: RescueCounts) => cutLog > 0,
  },
} satisfies Record<string, Rescue>;
export type RescueName = keyof typeof RESCUES;
export const RESCUE_NAMES = Object.keys(RESCUES) as RescueName[];

/** The rescue options a comma-separated list names; refuses a name that is not one. */
export function rescueNames(list: string): RescueName[] {
  const names = list.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !Object.hasOwn(RESCUES, name));
  if (unknown.length) throw new Error(`--rescue takes ${RESCUE_NAMES.join(", ")}, not ${unknown.join(", ")}`);
  return [...new Set(names as RescueName[])];
}

/** Why an archived module cannot be restored here: not configured, or configured without an archive hook. */
export const absentPlugin = (id: string, plugins: readonly ServerPlugin[] = []) =>
  plugins.some((plugin) => plugin.id === id) ? "configured here without archive support" : "not configured here";

/** How many records a manifest's files hold together. */
export const recordCount = (entries: Readonly<Record<string, ArchiveRecordEntry>>) =>
  Object.values(entries).reduce((sum, entry) => sum + entry.count, 0);

/** Archive files hold every private record of the instance: readable by their owner only. */
const ARCHIVE_FILE_MODE = 0o600;

export async function makeArchiveDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export async function writeArchiveFile(path: string, text: string): Promise<void> {
  await writeFile(path, text, { mode: ARCHIVE_FILE_MODE });
}

/** Refuses to write archive files at `path` inside a git working tree, where they could be committed. */
export async function refuseInsideWorkingTree(path: string): Promise<void> {
  for (let directory = resolve(path); ; directory = dirname(directory)) {
    if (await stat(join(directory, ".git")).catch(() => undefined))
      throw new ArchiveRefused(
        `${path} is inside the git working tree at ${directory}, where the archive's private records could be committed: write it outside the repository`,
      );
    if (dirname(directory) === directory) return;
  }
}

function measureCompressed() {
  const hash = createHash("sha256");
  let bytes = 0;
  return {
    stream: new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done(null, chunk);
      },
    }),
    finish: () => ({ bytes, sha256: hash.digest("hex") }),
  };
}

/** Writes `lines` (JSON texts) gzipped, one per line, and returns the file's hash, size and line count. */
export async function writeLines(
  directory: string,
  file: string,
  lines: AsyncIterable<string>,
): Promise<ArchiveRecordEntry> {
  const measure = measureCompressed();
  let count = 0;
  async function* counted() {
    for await (const line of lines) {
      count++;
      yield `${line}\n`;
    }
  }
  await pipeline(
    Readable.from(counted()),
    createGzip({ level: 6 }),
    measure.stream,
    createWriteStream(join(directory, file), { mode: ARCHIVE_FILE_MODE }),
  );
  return { file, count, ...measure.finish() };
}

/** A record that cannot be encoded is left out and given to `onBadRow`; without it, the write fails. */
export function writeRecordFile(
  directory: string,
  file: string,
  records: AsyncIterable<unknown>,
  onBadRow: (error: unknown) => void = (error) => {
    throw error;
  },
): Promise<ArchiveRecordEntry> {
  async function* lines() {
    for await (const record of records) {
      let line: string;
      try {
        line = JSON.stringify(encodeRecord(record));
      } catch (error) {
        onBadRow(error);
        continue;
      }
      yield line;
    }
  }
  return writeLines(directory, file, lines());
}

/** The file must be read to completion for its hash, size, and count checks to run. */
export async function* readRecordFile<T>(directory: string, entry: ArchiveRecordEntry, decode: (value: unknown) => T) {
  const measure = measureCompressed();
  const decoded = createGunzip();
  const completed = pipeline(createReadStream(join(directory, entry.file)), measure.stream, decoded);
  // The pipeline may fail before readline starts consuming it.
  void completed.catch(() => undefined);
  const lines = createInterface({ input: decoded, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of lines) {
      if (line === "") continue;
      count++;
      yield decode(JSON.parse(line));
    }
    await completed;
    const { sha256, bytes } = measure.finish();
    if (sha256 !== entry.sha256) throw new Error("does not match its recorded hash");
    if (bytes !== entry.bytes) throw new Error(`has ${bytes} bytes, the manifest says ${entry.bytes}`);
    if (count !== entry.count) throw new Error(`has ${count} records, the manifest says ${entry.count}`);
  } catch (error) {
    throw new ArchiveRefused(`${entry.file} cannot be read (${error instanceof Error ? error.message : "error"})`);
  } finally {
    lines.close();
    decoded.destroy();
    await completed.catch(() => undefined);
  }
}

export interface ImportOptions {
  /** The target instance's SERVER_SECRET. */
  secret: Uint8Array;
  /** The source instance's SERVER_SECRET, needed only when it differs from the target's. */
  oldSecret?: Uint8Array | undefined;
  /** Empty the archive's tables first (never implied). */
  replace?: boolean;
  /** Attempt recovery from damaged records while preserving public commitments. */
  recover?: boolean;
  /** The rescue options taken (`RESCUES`): recovery keeps what they name. */
  rescues?: readonly RescueName[];
  /** Run every check the import runs before writing, write nothing, and return what it would restore. */
  dryRun?: boolean;
  /** Allow restoring the core and configured plugins when an archived plugin is unavailable. */
  skipMissingPlugins?: boolean;
  /** Migrate the target after checking the archive and the existing data. */
  migrate?: boolean;
  /** This release's name (`PETITIONS_RELEASE`), which recovery compares with the archive's. */
  release?: string | undefined;
  log?: (line: string) => void;
  plugins?: readonly ServerPlugin[];
}

/** What losing deleted-account tombstones costs. */
export const deletedIdentifiersReusable = "Deleted author identifiers could be registered again.";

const pluginLoss =
  "those records are not restored, including any restriction a plugin enforces with them (such as a statement it holds back from the public), so what it restricted may become visible";

/** A refusal for archived modules that cannot be restored here, with what the operator can do instead. */
export const missingPlugins = (ids: readonly string[], problem: string, remedy: string) =>
  new ArchiveRefused(
    `archived plugins ${problem} (${ids.join(", ")}). ${remedy} or pass --skip-missing-plugins to import without their records: ${pluginLoss}`,
  );

/** The one statement made for each module left out under --skip-missing-plugins. */
export const skippedPluginNote = ({ id, count }: { id: string; count: number }, problem: string) =>
  `Skipping plugin ${id} (${count} records, ${problem}): ${pluginLoss}`;

/** A problem the export records for a table that holds rows no part of the archive carries. */
export const uncoveredProblem = (table: string): ArchiveProblem => ({
  scope: "table",
  part: table,
  reason:
    "holds rows that no part of the archive carries, most likely a deployment module's missing from SERVER_PLUGINS (copied raw)",
});

/** Whether a problem means only a module's data is missing (not loaded, or not configured), which --skip-missing-plugins accepts. */
export const missingModuleData = ({ scope }: ArchiveProblem) => scope === "module" || scope === "table";

/** The one statement made for each missing module's data an import goes on without. */
export const skippedModuleDataNote = (problem: ArchiveProblem) => `Skipping ${problemLine(problem)}: ${pluginLoss}`;

/** One problem an export recorded, in a line. */
export const problemLine = ({ scope, part, reason, written, skipped }: ArchiveProblem) =>
  `${scope} ${part}: ${reason}${written === undefined ? "" : ` (stopped after ${written} records)`}${skipped === undefined ? "" : ` (${skipped} rows left out)`}`;

/** The records of one kind, decoded. */
export const readKind = <K extends ArchiveKind>(directory: string, manifest: ArchiveManifest, kind: K) =>
  readRecordFile(directory, manifest.records[kind], (value) => decodeRecord(kind, value));

/** Reads a record file to its end, so its hash, size and count are checked, and keeps nothing. */
export async function verifyRecordFile(directory: string, entry: ArchiveRecordEntry): Promise<void> {
  for await (const _record of readRecordFile(directory, entry, (value) => value)) {
    // Nothing to do with it: reading to the end is the check.
  }
}
