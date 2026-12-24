// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** DB-free server boot, CLI, credential redaction, standby parsing, hook fallback, and concurrency-turn invariants. */
import { fileURLToPath, pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { Busy, type Storage } from "@petitions/core";
import { inTurns } from "@petitions/core/turns";
import { randomBytes } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { testConfig } from "@petitions/test-helpers/integration/harness";
import { runCommand } from "../src/cli/run.ts";
import { configFileUrl } from "../src/config-file.ts";
import { buildDependencies } from "../src/dependencies.ts";
import { errorDetails, errorName } from "../src/error-text.ts";
import { everyNamedStandbyRequired } from "../src/synchronous-standbys.ts";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("configuration & synchronous standbys", () => {
  it("resolves absolute and relative configuration paths without double-encoding spaces", () => {
    const root = pathToFileURL("/tmp/a checkout/");
    expect(fileURLToPath(configFileUrl({ CONFIG: "config/site name.ts" }, root))).toBe(
      "/tmp/a checkout/config/site name.ts",
    );
    expect(fileURLToPath(configFileUrl({ CONFIG: "/tmp/operator config/site.ts" }, root))).toBe(
      "/tmp/operator config/site.ts",
    );
    expect(fileURLToPath(configFileUrl({}, root))).toBe("/tmp/a checkout/config/site.example.ts");
  });

  it("accepts only synchronous_standby_names requiring every named standby (never wildcards or partial quorums)", () => {
    const nameArb = fc.stringMatching(/^[a-z][a-z0-9_]{1,10}$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(nameArb, { minLength: 2, maxLength: 5 }),
        fc.constantFrom("", "FIRST ", "ANY "),
        (names, prefix) => {
          const list = names.join(", ");
          expect(everyNamedStandbyRequired(`${prefix}${names.length} (${list})`)).toBe(true);
          expect(everyNamedStandbyRequired(`${prefix}${names.length - 1} (${list})`)).toBe(false);
          expect(everyNamedStandbyRequired(list)).toBe(false);
        },
      ),
    );
    expect(everyNamedStandbyRequired("reader")).toBe(true);
    expect(everyNamedStandbyRequired('"public reader"')).toBe(true);
    for (const bad of ["", "*", "2 (*, a)"]) expect(everyNamedStandbyRequired(bad), bad).toBe(false);
  });
});

describe("error redaction & CLI runner", () => {
  class DatabaseGone extends Error {}

  function captureStderr(): string[] {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (lines.push(String(text)), true));
    return lines;
  }

  it("names errors by class and always redacts URL credentials", () => {
    expect(errorName(new DatabaseGone("x"))).toBe("DatabaseGone");
    expect(errorName("text")).toBe("error");
    const several = [new DatabaseGone("x"), new TypeError("y"), new DatabaseGone("z")];
    expect(errorName(new AggregateError(several))).toBe("DatabaseGone, TypeError");
    const cred = fc.stringMatching(/^[A-Za-z0-9_-]{3,16}$/);
    fc.assert(
      fc.property(cred, cred, (user, secret) => {
        const out = errorDetails(new DatabaseGone(`cannot reach postgres://${user}:${secret}@db.internal:5432/main`));
        expect(out).toBe("DatabaseGone: cannot reach postgres://***@db.internal:5432/main");
        expect(out).not.toContain(secret);
      }),
    );
  });

  const command = {
    options: { force: { type: "boolean" as const, default: false } },
    positionals: 1,
    settings: ({ positionals: [name] }: { positionals: string[] }) => {
      if (!name) throw new Error("pass a name");
      return { name };
    },
    failure: () => "it failed",
  };

  it("refuses unknown options, extra args, and settings errors with status 2 (redacting URL credentials)", async () => {
    const lines = captureStderr();
    const run = vi.fn(async () => 0);
    for (const args of [["one", "--bogus"], ["one", "two"], []]) {
      await runCommand({ ...command, run }, args, {});
      expect(process.exitCode).toBe(2);
    }
    expect(run).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.stringContaining("'--bogus'"), "Unexpected argument 'two'.\n", "pass a name\n"]);

    lines.length = 0;
    await runCommand(
      {
        options: {},
        positionals: 0,
        settings: () => {
          throw new Error("DATABASE_URL postgres://app:secret@db.internal/main is not reachable");
        },
        run: async () => undefined,
        failure: () => "failed",
      },
      [],
      {},
    );
    expect(lines.join("")).toBe("DATABASE_URL postgres://***@db.internal/main is not reachable\n");
    expect(process.exitCode).toBe(2);
  });

  it("propagates work exit status, defaults to 0, and reports failures with status 1", async () => {
    const lines = captureStderr();
    await runCommand({ ...command, run: async () => 3 }, ["one"], {});
    expect(process.exitCode).toBe(3);
    await runCommand({ ...command, run: async () => undefined }, ["one", "--force"], {});
    expect(process.exitCode).toBe(0);
    await runCommand(
      {
        ...command,
        run: async (_settings, open) => {
          open("postgres://petitions:petitions@127.0.0.1:9/nowhere", { max: 1 });
          throw new Error("boom");
        },
      },
      ["one"],
      {},
    );
    expect(process.exitCode).toBe(1);
    expect(lines).toEqual(["it failed\n"]);
  });
});

describe("module hooks & concurrency turns", () => {
  class IdentityModuleDown extends Error {}

  it("answers a failing module hook's fallback and alerts once per failure run without leaking credentials", async () => {
    const alerts: string[] = [];
    const dependencies = await buildDependencies({
      config: testConfig(),
      region: portugal,
      storage: { getSiteLimits: async () => ({ values: {}, revision: 0 }) } as unknown as Storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      alert: (line) => alerts.push(line),
    });
    const failing = () => Promise.reject(new IdentityModuleDown("postgres://app:secret@db/main"));
    await expect(dependencies.hook("author identity", failing(), null)).resolves.toBeNull();
    await expect(dependencies.hook("author identity", failing(), null)).resolves.toBeNull();
    expect(alerts).toEqual(["author identity hook failed (IdentityModuleDown)"]);
    await expect(dependencies.hook("author identity", Promise.resolve("fine"), null)).resolves.toBe("fine");
    await dependencies.hook("author identity", failing(), null);
    expect(alerts).toHaveLength(2);
    await expect(dependencies.hook("author identity", undefined, null)).resolves.toBeUndefined();
  });

  it("runs turns in FIFO order up to concurrency/queue limits, releases on failure, and refuses overflow with Busy", async () => {
    const inTurn = inTurns(2, 1);
    const started: string[] = [];
    const ends = new Map<string, () => void>();
    const work = (name: string) => () => {
      started.push(name);
      return new Promise<string>((resolve) => ends.set(name, () => resolve(name)));
    };
    const first = inTurn(work("first"));
    const second = inTurn(work("second"));
    const third = inTurn(work("third"));
    await expect(inTurn(work("fourth"))).rejects.toBeInstanceOf(Busy);
    expect(started).toEqual(["first", "second"]);
    ends.get("second")!();
    await expect(second).resolves.toBe("second");
    expect(started).toEqual(["first", "second", "third"]);
    ends.get("first")!();
    ends.get("third")!();
    await expect(Promise.all([first, third])).resolves.toEqual(["first", "third"]);

    const single = inTurns(1, 1);
    const failing = single(() => Promise.reject(new Error("broken")));
    const next = single(async () => "done");
    await expect(failing).rejects.toThrow("broken");
    await expect(next).resolves.toBe("done");
    await expect(single(async () => "after")).resolves.toBe("after");
  });
});
