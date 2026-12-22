// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Trusted, optional deployment modules. No module is discovered implicitly. */
import type { Hono } from "hono";
import { isArchiveName } from "@petitions/core/archive";
import type { Sql, SqlQueries } from "@petitions/adapter-postgres";
import type { ServerDependencies } from "./dependencies.ts";
import type { AppEnvironment } from "./http.ts";
import { isModuleSessionPath } from "./security/route-policy.ts";

export interface ServerPluginRuntime {
  routes?(app: Hono<AppEnvironment>): void;
  /**
   * API routes of this module that read the account session (`readsSession`): each one and what is below it. They
   * are mounted with the account's API; the module's other routes go to the public site, which has no session.
   */
  sessionPaths?: readonly string[];
  tick?(): Promise<void>;
  stop?(): Promise<void>;
}
/**
 * A core record kind that plugin records can belong to, named as the archive names it. A `petitionChange` owner
 * field holds the change's `seq`, and the kind's one `petition` field names the petition it belongs to.
 */
export type PluginRecordOwner = "account" | "petition" | "petitionChange";
export const PLUGIN_RECORD_OWNERS: readonly string[] = [
  "account",
  "petition",
  "petitionChange",
] satisfies PluginRecordOwner[];

/** Whether one kind's owner fields are sound: known owners, and a `petitionChange` only beside one `petition`. */
export function validOwnerFields(fields: unknown): fields is Readonly<Record<string, PluginRecordOwner>> {
  if (typeof fields !== "object" || fields === null) return false;
  const owners = Object.values(fields);
  return (
    owners.every((owner) => PLUGIN_RECORD_OWNERS.includes(owner)) &&
    (!owners.includes("petitionChange") || owners.filter((owner) => owner === "petition").length === 1)
  );
}

/** The ordered archive kinds and storage hooks for a deployment module. */
export interface PluginArchive {
  readonly kinds: readonly string[];
  /**
   * Per kind, the fields that name the core record a plugin record belongs to. `--recover` leaves out a plugin
   * record whose owner it left out, so nothing tied to a lost account, petition or petition change is restored without
   * it. A kind without an entry has no core owner.
   */
  readonly owners: Readonly<Record<string, Readonly<Record<string, PluginRecordOwner>>>>;
  /**
   * Every table the module keeps, its records' and its transient ones alike. Export warns about any other
   * table that holds rows, so a table missing here reads as data left out of the archive.
   */
  readonly tables: readonly string[];
  migrate(sql: Sql): Promise<void>;
  holdsData(sql: SqlQueries): Promise<boolean>;
  /** The tables an import with `--replace` empties: the records' and the transient ones, never the schema's. */
  readonly emptied: readonly string[];
  read(sql: SqlQueries, kind: string): AsyncIterable<unknown>;
  /** Restores records in their archive representation, after JSON parsing. */
  restore(sql: SqlQueries, kind: string, records: AsyncIterable<unknown>): Promise<void>;
}

export interface ServerPlugin {
  id: string;
  archive?: PluginArchive;
  setup(context: { dependencies: ServerDependencies; sql: Sql }): ServerPluginRuntime | Promise<ServerPluginRuntime>;
}

/**
 * Adds a module's messages to the host's catalogs and returns the undo for the module's `stop`.
 *
 * In place, key by key: translators made before the module loaded hold these same objects, so a catalog
 * replaced by a copy would leave them reading the old one. Locales the host does not have are skipped.
 */
export function addMessages(
  locales: Record<string, Record<string, string>>,
  messages: Readonly<Record<string, Readonly<Record<string, string>>>>,
): () => void {
  const undo: (() => void)[] = [];
  for (const [locale, added] of Object.entries(messages)) {
    const catalog = locales[locale];
    if (!catalog) continue;
    for (const [key, message] of Object.entries(added)) {
      const previous = catalog[key];
      undo.push(() => {
        if (previous === undefined) Reflect.deleteProperty(catalog, key);
        else catalog[key] = previous;
      });
      catalog[key] = message;
    }
  }
  return () => {
    for (const step of undo.reverse()) step();
  };
}

/**
 * The URLs in a comma-separated `SERVER_PLUGINS` value, none when it is empty. Throws for a URL that is not an
 * absolute local `file:///` URL without host, query or fragment, and for a repeated one.
 */
export function pluginUrls(value = ""): string[] {
  const urls = value.trim() ? value.split(",").map((part) => part.trim()) : [];
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (!parsed || !url.startsWith("file:///") || parsed.host || parsed.search || parsed.hash)
      throw new Error(`SERVER_PLUGINS must contain absolute local file URLs, not "${url}"`);
  }
  if (new Set(urls).size !== urls.length) throw new Error("duplicate SERVER_PLUGINS URL");
  return urls;
}

/** Whether a module's default export is a server plugin: an id and a setup function, checked before use. */
function isServerPlugin(value: unknown): value is ServerPlugin {
  if (typeof value !== "object" || value === null) return false;
  const { id, setup } = value as Record<string, unknown>;
  return typeof id === "string" && id.trim() !== "" && typeof setup === "function";
}

type ImportModule = (url: string) => Promise<{ default?: unknown }>;

function validPluginArchive(id: string, archive: PluginArchive): boolean {
  return (
    typeof archive === "object" &&
    archive !== null &&
    isArchiveName(id) &&
    Array.isArray(archive.kinds) &&
    archive.kinds.length > 0 &&
    archive.kinds.every((kind) => typeof kind === "string" && isArchiveName(kind)) &&
    new Set(archive.kinds).size === archive.kinds.length &&
    Array.isArray(archive.tables) &&
    archive.tables.every((table) => typeof table === "string" && table !== "") &&
    Array.isArray(archive.emptied) &&
    archive.emptied.every((table) => archive.tables.includes(table)) &&
    typeof archive.owners === "object" &&
    archive.owners !== null &&
    Object.entries(archive.owners).every(
      ([kind, fields]) => archive.kinds.includes(kind) && validOwnerFields(fields),
    ) &&
    [archive.migrate, archive.holdsData, archive.read, archive.restore].every((hook) => typeof hook === "function")
  );
}

async function importServerPlugin(url: string, importModule: ImportModule, ids: Set<string>): Promise<ServerPlugin> {
  const plugin = (await importModule(url)).default;
  if (!isServerPlugin(plugin)) throw new Error("invalid server plugin export");
  if (ids.has(plugin.id)) throw new Error("duplicate server plugin id");
  if (plugin.archive !== undefined && !validPluginArchive(plugin.id, plugin.archive))
    throw new Error(
      `server plugin ${plugin.id} has an invalid archive hook (see PluginArchive in apps/server/src/plugins.ts): configure a version of the module built for this release, or leave it out of SERVER_PLUGINS`,
    );
  ids.add(plugin.id);
  return plugin;
}

const defaultImport: ImportModule = (url) => import(url);

export async function importServerPlugins(
  urls: readonly string[],
  importModule = defaultImport,
): Promise<ServerPlugin[]> {
  const plugins: ServerPlugin[] = [];
  const ids = new Set<string>();
  for (const url of pluginUrls(urls.join(","))) plugins.push(await importServerPlugin(url, importModule, ids));
  return plugins;
}

/** A configured module that did not load, and why. */
export interface UnloadedPlugin {
  url: string;
  reason: string;
}

/** For export: a module that fails to import or validate is named in `failed`, and the others still load. */
export async function importServerPluginsTolerantly(urls: readonly string[], importModule = defaultImport) {
  const plugins: ServerPlugin[] = [];
  const failed: UnloadedPlugin[] = [];
  const ids = new Set<string>();
  for (const url of pluginUrls(urls.join(",")))
    try {
      plugins.push(await importServerPlugin(url, importModule, ids));
    } catch (error) {
      failed.push({ url, reason: error instanceof Error ? error.message : String(error) });
    }
  return { plugins, failed };
}

export async function loadServerPlugins(
  urls: readonly string[],
  context: Parameters<ServerPlugin["setup"]>[0],
  importModule?: ImportModule,
) {
  const runtimes: ServerPluginRuntime[] = [];
  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      const errors: unknown[] = [];
      for (const runtime of [...runtimes].reverse()) {
        try {
          await runtime.stop?.();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "plugin shutdown failed");
    })());
  try {
    for (const plugin of await importServerPlugins(urls, importModule)) {
      const runtime = await plugin.setup(context);
      if (
        !runtime ||
        [runtime.routes, runtime.tick, runtime.stop].some((hook) => hook !== undefined && typeof hook !== "function") ||
        (runtime.sessionPaths !== undefined &&
          !(Array.isArray(runtime.sessionPaths) && runtime.sessionPaths.every(isModuleSessionPath)))
      ) {
        // Its setup may have started work: stopped with the others, when it says how.
        if (typeof runtime?.stop === "function") runtimes.push({ stop: () => runtime.stop!() });
        throw new Error("invalid server plugin runtime");
      }
      runtimes.push(runtime);
    }
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
  return {
    routes(app: Hono<AppEnvironment>) {
      for (const runtime of runtimes) {
        // Typed as returning nothing, but a module's code can still return a promise: its routes would come
        // after the server started serving, and its failure would be lost. That is refused at start.
        const returned: unknown = runtime.routes?.(app);
        if (returned instanceof Promise) {
          returned.catch(() => undefined);
          throw new Error("a server plugin registers its routes at once; its routes returned a promise");
        }
      }
    },
    sessionPaths: runtimes.flatMap((runtime) => runtime.sessionPaths ?? []),
    async tick() {
      const errors: unknown[] = [];
      for (const runtime of runtimes) {
        try {
          await runtime.tick?.();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "plugin scheduled work failed");
    },
    stop,
  };
}
