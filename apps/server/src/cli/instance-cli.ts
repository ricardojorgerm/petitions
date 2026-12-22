// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** `instance:export`, `instance:import` and `instance:verify` (shell access only): docs/instance-export-import.md. */
import { readFileSync } from "node:fs";
import {
  ArchiveRefused,
  archiveRecordCount,
  exportInstance,
  importArchive,
  moduleStatus,
  readManifest,
  scratchIntakeNote,
  uncoveredTables,
  uncoveredWarning,
  verifyArchive,
  verifyDatabase,
  type ImportResult,
} from "../archive/instance-archive.ts";
import { decodeServerSecret } from "../security/secret-box.ts";
import {
  problemLine,
  RESCUE_NAMES,
  RESCUES,
  rescueNames,
  type ImportOptions,
  type Rescue,
  type RescueName,
} from "../archive/archive-files.ts";
import type { Sql } from "@petitions/adapter-postgres";
import { importServerPlugins, importServerPluginsTolerantly, pluginUrls } from "../plugins.ts";
import { mainDatabaseUrl, runCommand } from "./run.ts";
import { errorDetails } from "../error-text.ts";

const log = (line: string) => process.stderr.write(`${line}\n`);
const findingLines = (findings: string[]) => findings.map((finding) => `  - ${finding}`).join("\n");

function reportVerificationFindings(title: string, findings: string[]): void {
  process.stderr.write(`${title}\n${findingLines(findings)}\n`);
}

const refusal = (error: ArchiveRefused) => `refused: ${error.message}\n${findingLines(error.findings)}`;

/**
 * After a strict import refuses the archive: what `--recover` would keep with each rescue option that applies, the
 * dry run to try, and the import of everything it can, with what that costs. `flags` repeats the options given.
 */
async function rescueAdvice(sql: Sql, directory: string, options: ImportOptions, flags: string): Promise<string> {
  const dryRun = (rescues: readonly RescueName[]) =>
    importArchive(sql, directory, { ...options, replace: false, recover: true, rescues, dryRun: true, log: () => {} });
  const rescue = (name: RescueName): Rescue => RESCUES[name];
  let result: ImportResult;
  try {
    const keeping = RESCUE_NAMES.filter((name) => !rescue(name).offered);
    result = await dryRun(keeping);
    const offered = RESCUE_NAMES.filter(
      (name) => rescue(name).offered?.(result.rescued!) ?? rescue(name).effect(result.rescued!),
    );
    if (offered.some((name) => !keeping.includes(name))) result = await dryRun(offered);
  } catch (error) {
    if (error instanceof ArchiveRefused) return `--recover would be refused too: ${error.message}`;
    throw error;
  }
  const offers = RESCUE_NAMES.flatMap((name) => {
    const effect = RESCUES[name].effect(result.rescued!);
    return effect ? [{ name, effect }] : [];
  });
  const recover = recoverWith(offers.map(({ name }) => name));
  const costs = [
    "what does not verify is left out, with what depends on it",
    ...offers.map(({ name }) => RESCUES[name].cost),
    ...(offers.length ? ["the log gains a public entry saying the instance was recovered"] : []),
  ];
  return [
    ...(offers.length
      ? [
          "Rescue options, each taken only when named:",
          ...offers.map(({ name, effect }) => `  --rescue ${name}: ${effect}.`),
        ]
      : ["No rescue option applies."]),
    `${await recoverSummary(directory, result, recover)} Its notes say what it leaves out and why; see them first, without writing anything:`,
    `  pnpm instance:import ${directory} ${recover}${flags} --dry-run`,
    "To import everything it can:",
    `  pnpm instance:import ${directory} ${recover}${flags}`,
    `It may not be what you want: ${costs.join("; ")}.`,
  ].join("\n");
}

const recoverWith = (rescues: readonly string[]) =>
  `--recover${rescues.length ? ` --rescue ${rescues.join(",")}` : ""}`;

/** The records a recovery imports from the archive, and those its rescues add to announce what they kept. */
async function recoverSummary(directory: string, result: ImportResult, recover: string) {
  const added = result.rescued?.added ?? 0;
  return `${recover} would import ${result.rows - added} of the archive's ${archiveRecordCount(await readManifest(directory))} records${added ? ` and add ${added} announcing its rescues` : ""}.`;
}

await runCommand({
  options: {
    replace: { type: "boolean", default: false },
    recover: { type: "boolean", default: false },
    "skip-missing-plugins": { type: "boolean", default: false },
    "old-secret-file": { type: "string" },
    rescue: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
  positionals: 2,
  settings({ values, positionals: [command, directory], environment }) {
    if (!["export", "import", "verify"].includes(command ?? "") || (command !== "verify" && !directory))
      throw new Error(
        `usage: instance-cli export <dir> | import <dir> [--replace] [--recover [--rescue ${RESCUE_NAMES.join("|")}[,…]] [--dry-run]] [--skip-missing-plugins] [--old-secret-file <file>] | verify [<dir>]`,
      );
    // These change how records are restored: refused where nothing is restored, so they are never silently ignored.
    const restoreOptions = (
      ["replace", "recover", "rescue", "dry-run", "skip-missing-plugins", "old-secret-file"] as const
    ).filter((option) => values[option] !== undefined && values[option] !== false);
    const restores = command === "import";
    if (!restores && restoreOptions.length)
      throw new Error(
        `${command} restores no records, so it does not take ${restoreOptions.map((option) => `--${option}`).join(", ")}: run it without them`,
      );
    if (values.recover && values.replace)
      throw new Error("--recover is for an import into an empty target and cannot be combined with --replace");
    if (!values.recover && (values.rescue !== undefined || values["dry-run"]))
      throw new Error("--rescue and --dry-run change what --recover does: add --recover");
    const rescues = values.rescue === undefined ? [] : rescueNames(values.rescue);
    const secret = decodeServerSecret(environment["SERVER_SECRET"]);
    if (restores && !secret) throw new Error("SERVER_SECRET is required: the archive's ticket keys are sealed with it");
    return {
      command: command as "export" | "import" | "verify",
      directory,
      // Checking an archive reads no database.
      databaseUrl: command === "verify" && directory ? undefined : mainDatabaseUrl(environment),
      secret,
      oldSecret: restores
        ? decodeServerSecret(
            values["old-secret-file"]
              ? readFileSync(values["old-secret-file"], "utf8")
              : environment["OLD_SERVER_SECRET"],
          )
        : undefined,
      replace: values.replace,
      recover: values.recover,
      rescues,
      dryRun: values["dry-run"],
      skipMissingPlugins: values["skip-missing-plugins"],
      // Repeated in the command line a refusal suggests.
      flags: `${values["skip-missing-plugins"] ? " --skip-missing-plugins" : ""}${values["old-secret-file"] ? ` --old-secret-file ${values["old-secret-file"]}` : ""}`,
      serverPlugins: environment["SERVER_PLUGINS"],
      release: environment["PETITIONS_RELEASE"],
    };
  },
  async run(
    {
      command,
      directory,
      databaseUrl,
      secret,
      oldSecret,
      replace,
      recover,
      rescues,
      dryRun,
      skipMissingPlugins,
      flags,
      serverPlugins,
      release,
    },
    open,
  ) {
    if (command === "verify" && directory) {
      const { manifest, findings, unreadableLog } = await verifyArchive(directory);
      if (findings.length) return (reportVerificationFindings("archive is not coherent:", findings), 1);
      const problems = manifest.problems ?? [];
      if (problems.length)
        reportVerificationFindings(
          "archive is coherent, but its export could not save everything, so import refuses it without --recover (or --skip-missing-plugins, when only modules' data is missing):",
          problems.map(problemLine),
        );
      if (unreadableLog)
        log(
          `archive is coherent, but ${unreadableLog} log entries chain and this release cannot read them, so import refuses it without --recover --rescue log`,
        );
      if (problems.length || unreadableLog) return 1;
      log(`archive is coherent (digest ${manifest.digest})`);
      return 0;
    }
    const sql = open(databaseUrl!, { max: 2 });
    // Export reads what it can: a module that does not load leaves its tables to the raw copy.
    const { plugins, failed } =
      command === "export"
        ? await importServerPluginsTolerantly(pluginUrls(serverPlugins))
        : { plugins: await importServerPlugins(pluginUrls(serverPlugins)), failed: [] };
    log(moduleStatus(plugins));
    for (const { url, reason } of failed)
      log(`WARNING: module ${url} did not load (${reason}); its tables are copied raw, not as records`);
    if (command === "verify") {
      const findings = await verifyDatabase(sql, plugins);
      if (findings.length) return (reportVerificationFindings("database is not coherent:", findings), 1);
      const uncovered = await uncoveredTables(sql, plugins);
      if (uncovered.length) {
        log(uncoveredWarning(uncovered));
        log("database is coherent, but an export from this environment would be INCOMPLETE (see the warning above)");
        return 1;
      }
      log("database is coherent");
      return 0;
    }
    if (command === "export") {
      const { manifest, findings, uncovered, scratchIntake } = await exportInstance(sql, directory!, {
        secret,
        log,
        plugins,
        unloaded: failed,
        release,
      });
      if (!secret)
        log("SERVER_SECRET not set: the archive records no secret fingerprint, so the import cannot check it");
      if (uncovered.length) log(uncoveredWarning(uncovered));
      log(`manifest digest: ${manifest.digest}`);
      if (findings.length) reportVerificationFindings("the export is NOT coherent; do not rely on it:", findings);
      const problems = manifest.problems ?? [];
      if (problems.length)
        reportVerificationFindings(
          `exported to ${directory}, but the export could not save everything; what it could not read is copied raw under raw/, and import refuses the archive without --recover (or --skip-missing-plugins, when only modules' data is missing):`,
          problems.map(problemLine),
        );
      if (scratchIntake) log(scratchIntakeNote);
      if (uncovered.length)
        log(
          `exported to ${directory}, but the export is INCOMPLETE: it leaves out ${uncovered.join(", ")} (see the warning above). Do not rely on it for a move`,
        );
      else if (!findings.length && !problems.length) log(`exported to ${directory}`);
      return findings.length || problems.length || uncovered.length ? 1 : 0;
    }
    const reported = new Set<string>();
    const options: ImportOptions = {
      secret: secret!,
      oldSecret,
      replace,
      recover,
      rescues,
      dryRun,
      skipMissingPlugins,
      release,
      migrate: true,
      plugins,
      log(line) {
        reported.add(line);
        log(line);
      },
    };
    let result: ImportResult;
    try {
      result = await importArchive(sql, directory!, options);
    } catch (error) {
      if (recover || !(error instanceof ArchiveRefused) || !error.recoverable) throw error;
      log(refusal(error));
      log(await rescueAdvice(sql, directory!, options, flags));
      return 1;
    }
    for (const note of result.notes) if (!reported.has(note)) log(`note: ${note}`);
    if (dryRun) {
      const summary = await recoverSummary(directory!, result, recoverWith(rescues));
      log(`Dry run, nothing was written: ${summary} The notes above say what it leaves out and why.`);
      return 0;
    }
    const imported = recover
      ? `imported ${result.rows} records, the part of the archive that verifies. What the notes above leave out is not on this instance: read them before starting it, and keep the damaged archive.`
      : `imported ${result.rows} records.`;
    log(`${imported} Set SITE_ORIGIN and SITE_RP_ID for this instance and start it.`);
    log("Shared lists are not imported: if this instance has a list store (LIST_STORAGE_URL), empty its bucket.");
    return 0;
  },
  failure(error, { command }) {
    if (error instanceof ArchiveRefused) return refusal(error);
    return `instance:${command} failed (${errorDetails(error)})`;
  },
});
