// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Edits to an instance archive's records that seal its manifest again, so only the records edited are wrong. */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { sealManifest, type ArchiveKind, type ArchiveManifest } from "@petitions/core/archive";
import { canonicalize, chainHash, GENESIS_HASH, LABELS, toBase64Url, utf8 } from "@petitions/crypto";

type Fields = Record<string, unknown>;

export const manifestOf = (directory: string) =>
  JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as ArchiveManifest;

/** Changes the records of one file in place. */
export async function changeRecords(
  directory: string,
  kind: ArchiveKind,
  change: (records: Fields[]) => void | Promise<void>,
) {
  const manifest = manifestOf(directory);
  const entry = manifest.records[kind];
  const file = join(directory, entry.file);
  const records = gunzipSync(readFileSync(file))
    .toString()
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Fields);
  await change(records);
  const compressed = gzipSync(records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  writeFileSync(file, compressed);
  entry.bytes = compressed.length;
  entry.sha256 = createHash("sha256").update(compressed).digest("hex");
  const { digest: _digest, ...body } = manifest;
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(await sealManifest(body)));
}

/** Changes one record of a file, by position or by what it holds. */
export const changeRecord = (
  directory: string,
  kind: ArchiveKind,
  which: number | ((record: Fields) => boolean),
  change: (record: Fields) => void,
) =>
  changeRecords(directory, kind, (records) => {
    change(records[typeof which === "number" ? which : records.findIndex(which)]!);
  });

/** Flattens the selected payloads, rebuilds the chain and returns the number of unreadable entries created. */
export async function unreadLog(directory: string, kinds: readonly string[]) {
  let rewritten = 0;
  await changeRecords(directory, "log", async (records) => {
    let previous: Uint8Array = GENESIS_HASH;
    for (const record of records) {
      if (kinds.includes(String(record["kind"]))) {
        const { data, ...fields } = JSON.parse(String(record["payload"])) as Fields;
        record["payload"] = canonicalize({ ...fields, ...(data as Fields) });
        rewritten++;
      }
      previous = await chainHash(LABELS.transparencyLog, previous, utf8(String(record["payload"])));
      record["entryHash"] = toBase64Url(previous);
    }
  });
  return rewritten;
}
