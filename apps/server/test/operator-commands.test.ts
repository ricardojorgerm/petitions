// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The operator commands, run as the operator runs them: they refuse incomplete or unsafe instructions before
 * changing anything, a valid instruction still succeeds, and each answers with the exit status it documents.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { dayIn } from "@petitions/core";
import { toBase64Url } from "@petitions/crypto";
import {
  createTestDatabase,
  TEST_DATABASE_URL,
  type TestDatabase,
} from "../../../packages/adapter-postgres/src/testing.ts";
import { changeRecord, unreadLog } from "./archive-edits.ts";

const command = (name: string) => fileURLToPath(new URL(`../src/cli/${name}`, import.meta.url));
/** A database that refuses every connection at once: a command that reaches it has started its work. */
const unreachable = "postgres://petitions:petitions@127.0.0.1:9/nowhere";
const withSchema = (url: string, schema: string) => `${url}${url.includes("?") ? "&" : "?"}search_path=${schema}`;

function run(name: string, args: readonly string[], env: Record<string, string>) {
  const result = spawnSync(process.execPath, [command(name), ...args], {
    env: { PATH: process.env["PATH"] ?? "", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

let database: TestDatabase;
let mainUrl: string;
const registry = () => database.sql`select shard, owner, epoch::int as epoch from scratch_shards order by shard`;

beforeAll(async () => {
  database = await createTestDatabase();
  mainUrl = withSchema(TEST_DATABASE_URL, database.schema);
  await database.sql`insert into scratch_shards (shard, owner, epoch)
    select shard, 'primary', 4 from generate_series(0, 17) as shard`;
});
afterAll(() => database.drop());

it("scratch:drain asks for a node, and refuses one main does not list without changing anything", async () => {
  const unnamed = run("scratch-drain-cli.ts", [], { DATABASE_URL: mainUrl });
  expect(unnamed.status).not.toBe(0);
  expect(unnamed.output).toContain("Pass the node's id");

  const unknown = run("scratch-drain-cli.ts", ["no-such-node"], { DATABASE_URL: mainUrl });
  expect(unknown.status).toBe(1);
  expect(unknown.output).toContain("Main lists no such scratch node");
  expect(await database.sql`select 1 from scratch_nodes`).toEqual([]);

  const failed = run("scratch-drain-cli.ts", ["node"], { DATABASE_URL: unreachable });
  expect(failed.status).toBe(1);
  expect(failed.output).toContain("Scratch drain failed");
});

it("scratch:status prints the registry, and fails with its own line when main cannot be read", () => {
  const status = run("scratch-status-cli.ts", [], { DATABASE_URL: mainUrl });
  expect(status.status).toBe(0);
  expect(JSON.parse(status.output)).toBeTypeOf("object");
  const failed = run("scratch-status-cli.ts", [], { DATABASE_URL: unreachable });
  expect(failed.status).toBe(1);
  expect(failed.output).toContain("Could not read scratch status from main");
  const unset = run("scratch-status-cli.ts", [], {});
  expect(unset.status).not.toBe(0);
  expect(unset.output).toContain("Set DATABASE_URL to main");
});

it("admin:recovery-code creates the administrator on the site's day, then issues a new code on each later run", async () => {
  // A zone whose day is not UTC's now, as the administrator chose it in Limits: the account is stamped with it.
  const zone = new Date().getUTCHours() >= 12 ? "Pacific/Kiritimati" : "Etc/GMT+12";
  await database.sql`update site_limits set revision = revision + 1, limit_values = ${database.sql.json({ timeZone: zone })}`;
  const created = run("admin-cli.ts", [], { DATABASE_URL: mainUrl });
  expect(created.status).toBe(0);
  expect(created.output).toContain("Administrator account created.");
  const [account] = await database.sql`select created_day::text as day from accounts
    where id = (select account_id from administrator)`;
  expect(account!["day"]).toBe(dayIn(new Date(), zone));
  const again = run("admin-cli.ts", [], { DATABASE_URL: mainUrl });
  expect(again.status).toBe(0);
  expect(again.output).toContain("new recovery code issued");
  expect(run("admin-cli.ts", [], { DATABASE_URL: unreachable }).status).not.toBe(0);
});

it("commands that work on main refuse to run without DATABASE_URL rather than assume a local database", () => {
  const secret = toBase64Url(new Uint8Array(32).fill(42));
  for (const [name, args] of [
    ["admin-cli.ts", []],
    ["instance-cli.ts", ["export", join(tmpdir(), "never-written")]],
    ["instance-cli.ts", ["import", join(tmpdir(), "never-read")]],
    ["instance-cli.ts", ["verify"]],
  ] as const) {
    const unset = run(name, args, { SERVER_SECRET: secret });
    expect(unset.status).toBe(2);
    expect(unset.output).toContain("Set DATABASE_URL to main");
  }
  // A failure names what failed without the credentials of the database it could not reach.
  const failed = run("instance-cli.ts", ["verify"], { DATABASE_URL: unreachable });
  expect(failed.status).toBe(1);
  expect(failed.output).toMatch(/^instance:verify failed \(Error: /m);
  expect(failed.output).not.toContain("petitions:petitions@");
});

it("instance commands take export, import or verify, and answer 2 for a wrong use and 1 for an incoherent archive, an incomplete export or one with problems", async () => {
  const directory = mkdtempSync(join(tmpdir(), "instance-cli-"));
  try {
    const env = { DATABASE_URL: mainUrl };
    for (const args of [[], ["bogus"], ["export"], ["import"]]) {
      const usage = run("instance-cli.ts", args, env);
      expect(usage.status).toBe(2);
      expect(usage.output).toContain("usage: instance-cli");
    }
    const verifiedDatabase = run("instance-cli.ts", ["verify"], env);
    expect(verifiedDatabase.status).toBe(0);
    expect(verifiedDatabase.output).toContain("database is coherent");
    const missing = run("instance-cli.ts", ["verify", join(directory, "missing")], env);
    expect(missing.status).toBe(1);
    expect(missing.output).toContain("refused:");
    const archive = join(directory, "archive");
    const exported = run("instance-cli.ts", ["export", archive], env);
    expect(exported.status).toBe(0);
    expect(exported.output).toContain("modules: none configured (SERVER_PLUGINS is empty)");
    // This main records a scratch node, so the export says what it cannot see.
    expect(exported.output).toContain(
      "note: scratch may hold acknowledged signatures not yet published; drain before a move",
    );
    expect(exported.output).toContain(`exported to ${archive}`);
    const verified = run("instance-cli.ts", ["verify", archive], env);
    expect(verified.status).toBe(0);
    expect(verified.output).toContain("archive is coherent");
    const noSecret = run("instance-cli.ts", ["import", archive, "--replace"], env);
    expect(noSecret.status).toBe(2);
    expect(noSecret.output).toContain("SERVER_SECRET is required");

    // A table no part of the archive carries, as a module's would be when SERVER_PLUGINS is not set here.
    await database.sql`create table stray_module_notes (id text primary key)`;
    await database.sql`insert into stray_module_notes values ('kept')`;
    const incomplete = run("instance-cli.ts", ["export", join(directory, "incomplete")], env);
    expect(incomplete.status).toBe(1);
    expect(incomplete.output).toContain(
      "WARNING: table stray_module_notes holds rows that this archive does not carry",
    );
    expect(incomplete.output).toContain("set SERVER_PLUGINS in this command's environment");
    expect(incomplete.output.trimEnd().split("\n").at(-1)).toMatch(
      /export is INCOMPLETE: it leaves out stray_module_notes/,
    );
    const unverified = run("instance-cli.ts", ["verify"], env);
    expect(unverified.status).toBe(1);
    expect(unverified.output).toContain("an export from this environment would be INCOMPLETE");

    // A configured module that does not load: export writes the rest and lists it; import refuses the archive.
    const module = join(directory, "module.mjs");
    writeFileSync(module, "export default {};\n");
    const withProblems = join(directory, "with-problems");
    const unloaded = run("instance-cli.ts", ["export", withProblems], {
      ...env,
      SERVER_PLUGINS: pathToFileURL(module).href,
      PETITIONS_RELEASE: "test-release",
    });
    expect(unloaded.status).toBe(1);
    expect(unloaded.output).toContain(`WARNING: module ${pathToFileURL(module).href} did not load`);
    expect(unloaded.output).toContain("the export could not save everything");
    const manifest = JSON.parse(readFileSync(join(withProblems, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["release"]).toBe("test-release");
    expect(Object.keys(manifest["raw"] as object)).toEqual(["stray_module_notes"]);
    const refused = run("instance-cli.ts", ["import", withProblems], {
      ...env,
      SERVER_SECRET: "A".repeat(43),
    });
    expect(refused.status).toBe(1);
    expect(refused.output).toMatch(/refused: the export that wrote this archive could not save everything.*--recover/);
  } finally {
    await database.sql`drop table if exists stray_module_notes`;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("instance:import names the rescue options a refused archive has, and the import of everything; --dry-run writes nothing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "instance-cli-rescue-"));
  const target = await createTestDatabase();
  try {
    const fixture = (name: string) => {
      const archive = join(directory, name);
      cpSync(fileURLToPath(new URL("fixtures/instance-archive-v4", import.meta.url)), archive, { recursive: true });
      return archive;
    };
    const archive = fixture("archive");
    expect(await unreadLog(archive, ["retrieval", "change", "publish"])).toBe(7);
    const env = {
      DATABASE_URL: withSchema(TEST_DATABASE_URL, target.schema),
      SERVER_SECRET: toBase64Url(new Uint8Array(32).fill(42)), // The fixture's test secret.
    };
    const written = async () => (await target.sql`select seq from transparency_log`).length;

    for (const [args, message] of [
      [["--rescue", "log"], "--rescue and --dry-run change what --recover does: add --recover"],
      [["--dry-run"], "--rescue and --dry-run change what --recover does: add --recover"],
      [["--recover", "--rescue", "log,bogus"], "--rescue takes log, petitions, epochs, restart, not bogus"],
    ] as const) {
      const misused = run("instance-cli.ts", ["import", archive, ...args], env);
      expect(misused.status).toBe(2);
      expect(misused.output).toContain(message);
    }
    const verified = run("instance-cli.ts", ["verify", archive], env);
    expect(verified.status).toBe(1);
    expect(verified.output).toContain("archive is not coherent:\n  - petition: publication is logged 0 times");

    const refused = run("instance-cli.ts", ["import", archive], env);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("refused: the archive is not coherent");
    expect(refused.output).toContain(
      [
        "Rescue options, each taken only when named:",
        "  --rescue log: keeps the 7 log entries that chain but that this release cannot read. Nothing is read from them, so a record that needs what they say is left out unless another rescue keeps it.",
        "  --rescue petitions: keeps 2 petitions the log does not publish, on their authors' own signatures. They come back closed, so no one can sign them, and their publication is announced again.",
        "--recover --rescue log,petitions would import 85 of the archive's 96 records and add 5 announcing its rescues. Its notes say what it leaves out and why; see them first, without writing anything:",
        `  pnpm instance:import ${archive} --recover --rescue log,petitions --dry-run`,
        "To import everything it can:",
        `  pnpm instance:import ${archive} --recover --rescue log,petitions`,
        "It may not be what you want: what does not verify is left out, with what depends on it; log entries this release cannot read stay in the public log, unread; petitions come back closed and are confirmed only by their authors' signatures, not by the public log; the log gains a public entry saying the instance was recovered.",
      ].join("\n"),
    );

    const rescue = ["import", archive, "--recover", "--rescue", "log,petitions"];
    const dryRun = run("instance-cli.ts", [...rescue, "--dry-run"], env);
    expect(dryRun.status).toBe(0);
    expect(dryRun.output).toContain("--rescue log keeps the 7 log entries");
    expect(dryRun.output.trimEnd().split("\n").at(-1)).toBe(
      "Dry run, nothing was written: --recover --rescue log,petitions would import 85 of the archive's 96 records and add 5 announcing its rescues. The notes above say what it leaves out and why.",
    );
    expect(await written()).toBe(0);

    // Where no rescue option applies, recovery alone is what imports everything it can.
    const broken = fixture("broken");
    await changeRecord(broken, "signatureLog", 0, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const unsound = run("instance-cli.ts", ["import", broken], env);
    expect(unsound.status).toBe(1);
    expect(unsound.output).toContain(
      [
        "No rescue option applies.",
        "--recover would import 93 of the archive's 96 records. Its notes say what it leaves out and why; see them first, without writing anything:",
        `  pnpm instance:import ${broken} --recover --dry-run`,
        "To import everything it can:",
        `  pnpm instance:import ${broken} --recover`,
        "It may not be what you want: what does not verify is left out, with what depends on it.",
      ].join("\n"),
    );

    // A log whose chain breaks is cut, which a restart does not contradict: offered, and in the import of everything.
    const cut = fixture("cut");
    await changeRecord(cut, "log", 18, (record) => {
      record["entryHash"] = toBase64Url(new Uint8Array(32));
    });
    const restart = run("instance-cli.ts", ["import", cut], env);
    expect(restart.status).toBe(1);
    expect(restart.output).toMatch(/^ {2}--rescue restart: starts a new public log\. The 18 entries/m);
    expect(restart.output).toContain(`  pnpm instance:import ${cut} --recover --rescue restart\n`);

    const rescued = run("instance-cli.ts", rescue, env);
    expect(rescued.status).toBe(0);
    expect(rescued.output).toContain("imported 90 records");
    expect(await written()).toBe(25);
  } finally {
    await target.drop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("scratch:reconcile needs main and the servers' secret, and fails with status 1 when it cannot reach every node", () => {
  const secret = toBase64Url(new Uint8Array(32).fill(42));
  const unset = run("scratch-reconcile-cli.ts", [], { DATABASE_URL: unreachable });
  expect(unset.status).toBe(2);
  expect(unset.output).toContain("Set SERVER_SECRET");
  for (const args of [[], ["--repair"]]) {
    const failed = run("scratch-reconcile-cli.ts", args, { DATABASE_URL: mainUrl, SERVER_SECRET: secret });
    expect(failed.status).toBe(1);
    expect(failed.output).toContain("Scratch reconcile failed");
  }
});

it("scratch:discard does nothing without its confirmation, and fails with status 1 when it cannot reach every node", async () => {
  const before = await registry();
  const secret = toBase64Url(new Uint8Array(32).fill(42));
  const unconfirmed = run("scratch-discard-cli.ts", [], { DATABASE_URL: mainUrl, SERVER_SECRET: secret });
  expect(unconfirmed.status).toBe(2);
  expect(unconfirmed.output).toContain("Pass --lose-unpublished to go on");
  const failed = run("scratch-discard-cli.ts", ["--lose-unpublished"], {
    DATABASE_URL: mainUrl,
    SERVER_SECRET: secret,
  });
  expect(failed.status).toBe(1);
  expect(failed.output).toContain("Scratch discard failed");
  expect(await registry()).toEqual(before);
});
