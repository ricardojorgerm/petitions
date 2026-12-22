// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How an operator command runs: arguments are parsed strictly; settings are checked before any database is touched,
 * and what that step throws is printed as one line with exit status 2; a failure of the work exits with status 1;
 * every pool the command opened is ended whatever happens.
 */
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { connect } from "@petitions/adapter-postgres";
import { withoutCredentials } from "../error-text.ts";
import { linkOverHttp } from "../scratch/link.ts";
import { createSecretBox, decodeServerSecret } from "../security/secret-box.ts";

type Values<Options extends ParseArgsOptionsConfig> = ReturnType<
  typeof parseArgs<{ options: Options; allowPositionals: true; strict: true }>
>["values"];

interface Command<Options extends ParseArgsOptionsConfig, Settings> {
  /** The options the command knows; any other is refused. */
  options: Options;
  /** How many positional arguments the command takes at most. */
  positionals: number;
  /** Reads the arguments and the environment into what the work needs. What it throws is a refusal. */
  settings(input: {
    values: Values<Options>;
    positionals: string[];
    environment: NodeJS.ProcessEnv;
  }): Settings | Promise<Settings>;
  /** The work, opening its databases with `open`. It answers its exit status as a number, or nothing for 0. */
  run(settings: Settings, open: typeof connect): Promise<unknown>;
  /** The line printed when the work fails: what failed and what to do next, never a URL or a secret. */
  failure(error: unknown, settings: Settings): string;
}

/** The main database's URL, which a command never assumes: it must name the database it works on. */
export function mainDatabaseUrl(environment: NodeJS.ProcessEnv): string {
  const url = environment["DATABASE_URL"];
  if (!url) throw new Error("Set DATABASE_URL to main");
  return url;
}

/** `--without <node id>`, as often as needed: scratch nodes the operator declares gone for good, never called. */
export const withoutOption = { without: { type: "string", multiple: true, default: [] as string[] } } as const;

/** What an operator's command needs to call the nodes: main, which lists them, and the link under `SERVER_SECRET`. */
export async function linkSettings(environment: NodeJS.ProcessEnv) {
  const mainUrl = mainDatabaseUrl(environment);
  const secret = decodeServerSecret(environment["SERVER_SECRET"]);
  if (!secret) throw new Error("Set SERVER_SECRET to the servers' own: it signs the calls to the scratch nodes");
  return { mainUrl, transport: linkOverHttp(await createSecretBox(secret)) };
}

export function reportGone(nodes: readonly string[]): void {
  for (const node of nodes)
    process.stdout.write(`Node ${node}: declared gone and taken off main's list; what only it held is lost.\n`);
}

/** Runs a command with this process's arguments and environment, and sets the exit status. */
export async function runCommand<Options extends ParseArgsOptionsConfig, Settings>(
  command: Command<Options, Settings>,
  args: readonly string[] = process.argv.slice(2),
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  let settings: Settings;
  try {
    const { values, positionals } = parseArgs({ args, options: command.options, allowPositionals: true, strict: true });
    if (positionals.length > command.positionals)
      throw new Error(`Unexpected argument '${positionals[command.positionals]}'.`);
    settings = await command.settings({ values, positionals, environment });
  } catch (error) {
    process.stderr.write(`${withoutCredentials(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 2;
    return;
  }
  const pools: ReturnType<typeof connect>[] = [];
  const open: typeof connect = (url, options) => {
    const pool = connect(url, options);
    pools.push(pool);
    return pool;
  };
  try {
    const status = await command.run(settings, open);
    process.exitCode = typeof status === "number" ? status : 0;
  } catch (error) {
    process.stderr.write(`${command.failure(error, settings)}\n`);
    process.exitCode = 1;
  } finally {
    await Promise.allSettled(pools.map((pool) => pool.end({ timeout: 5 })));
  }
}
