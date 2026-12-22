// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Server settings: read from the environment, then checked before anything connects. */
import type { Hono } from "hono";
import { createS3Files, parseS3Url } from "@petitions/adapter-s3";
import { createCaptureMailer, createSmtpMailer } from "@petitions/adapter-smtp";
import { parseSiteConfig, type Mailer, type SharedFiles, type SiteConfig } from "@petitions/core";
import { randomBytes } from "@petitions/crypto/primitives";
import { fileURLToPath } from "node:url";
import { readBrandFiles, type BrandFiles } from "./brand-files.ts";
import { configFileUrl } from "./config-file.ts";
import { loadLocales, type AssetManifest } from "./dependencies.ts";
import { readSiteText, type SiteText } from "./site-text.ts";
import { emailImages } from "./views/email.ts";
import { proxyList, type AppEnvironment, type ProxyTrust } from "./http.ts";
import { pluginUrls } from "./plugins.ts";
import { decodeServerSecret } from "./security/secret-box.ts";

export interface ServerSettings {
  /** Explicit trusted local module URLs; empty by default. */
  plugins?: readonly string[];
  config: SiteConfig;
  /** The files the config's brand settings name (`site.logo`, `site.textFont` …). */
  brand?: BrandFiles;
  /** The site's own texts (`site.text`). */
  text?: SiteText;
  databaseUrl: string;
  /** The node's own Valkey, which holds its scratch journal (`SCRATCH_VALKEY_URL`). */
  scratchValkeyUrl?: string;
  /** Where the other scratch nodes reach this one (`SCRATCH_NODE_ADDRESS`): the link listens on its port. */
  scratchNodeAddress?: { host: string; port: number };
  /** How many scratch nodes should hold each shard, its owner included; one when unset. */
  scratchCopies?: number;
  scratchLogShardHealth?: boolean;
  /** Exit on sustained local intake failure when a supervisor will restart this process. */
  restartOnIntakeFailure?: boolean;
  publicDatabaseUrl?: string;
  pools: { main: number; public: number };
  serverSecret: Uint8Array;
  mailer: Mailer;
  /** The list store (`LIST_STORAGE_URL`): without one, lists are not shared as links. */
  sharedFiles?: SharedFiles;
  production: boolean;
  trustProxy: ProxyTrust;
  port: number;
  host: string;
  schedulerIntervalMilliseconds: number;
  shutdownGraceMilliseconds: number;
  /** Extra pages before the petition routes (the demo guide). */
  routes?: (app: Hono<AppEnvironment>) => void;
  /** Built client assets; read from the build output when omitted. Tests supply their own. */
  assets?: AssetManifest;
}

const ROOT = new URL("../../../", import.meta.url);

function readPositiveIntegerSetting(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const text = environment[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a whole number of at least 1`);
  return value;
}

/** `SCRATCH_NODE_ADDRESS` as the host and port the other nodes call; nothing when unset. Throws for any other form. */
function readNodeAddress(text: string | undefined): ServerSettings["scratchNodeAddress"] {
  if (!text) return undefined;
  const url = URL.parse(`http://${text}`);
  if (!url?.port || url.host !== text)
    throw new Error("SCRATCH_NODE_ADDRESS must be host:port, the address the other scratch nodes reach this one at");
  return { host: url.host, port: Number(url.port) };
}

/** `SCRATCH_VALKEY_URL` when it is a Valkey address; nothing when unset. Throws for any other form. */
function readValkeyUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const url = URL.parse(text);
  if (!url || !["valkey:", "valkeys:"].includes(url.protocol) || !url.hostname || !/^\/?\d*$/.test(url.pathname))
    throw new Error("SCRATCH_VALKEY_URL must be valkey://[user:password@]host[:port][/database] (valkeys:// for TLS)");
  return text;
}

/** `LIST_STORAGE_URL`'s store; nothing when unset. Throws for any other form. */
function readListStorage(text: string | undefined): SharedFiles | undefined {
  if (!text) return undefined;
  const location = parseS3Url(text);
  if (!location)
    throw new Error("LIST_STORAGE_URL must be http(s)://<key id>:<secret>@<host>[:port]/<bucket>[?region=<region>]");
  return createS3Files(location);
}

const JOURNAL_IN_MAIN = "removals are recorded in main (DATABASE_URL) only";
const SCRATCH_IN_VALKEY = "a scratch node keeps its journal in its own Valkey, SCRATCH_VALKEY_URL";
/** Settings that are not read, each with what is used in its place: one that is set is refused by name. */
const REMOVED_SETTINGS: Readonly<Record<string, string>> = {
  JOURNAL_DATABASE_URL: JOURNAL_IN_MAIN,
  JOURNAL_REPLICA_DATABASE_URLS: JOURNAL_IN_MAIN,
  REQUIRE_DATABASE_JOURNAL: JOURNAL_IN_MAIN,
  SCRATCH_DATABASE_URL: SCRATCH_IN_VALKEY,
  SCRATCH_POOL_MAX: SCRATCH_IN_VALKEY,
  SCRATCH_RECONCILE_OTHER_URLS: "scratch:reconcile reaches the nodes main lists over the link",
};

function refuseRemovedSettings(environment: NodeJS.ProcessEnv): void {
  for (const [name, replacement] of Object.entries(REMOVED_SETTINGS))
    if (environment[name]) throw new Error(`${name} is no longer a setting (${replacement}): remove it`);
}

/**
 * The server's settings from the environment and the config file. Throws, naming the setting, for an invalid one;
 * production also requires `SERVER_SECRET`, `SMTP_URL` and `MAIL_FROM`.
 */
export async function settingsFromEnvironment(environment: NodeJS.ProcessEnv): Promise<ServerSettings> {
  const config = parseSiteConfig((await import(configFileUrl(environment, ROOT).href)).default);
  const production = environment["NODE_ENV"] === "production";
  refuseRemovedSettings(environment);
  const directory = fileURLToPath(new URL("config/", ROOT));
  const brand = readBrandFiles(config.site, directory);
  const text = readSiteText(config.site, directory, loadLocales(config.site.locales));
  for (const warning of brand.warnings ?? []) console.warn(warning);

  let serverSecret = decodeServerSecret(environment["SERVER_SECRET"]);
  if (!serverSecret && production) {
    // A temporary secret would make this epoch's ticket keys, sessions and queued mail unreadable
    // after the next restart; refuse to start instead.
    throw new Error("SERVER_SECRET is required when NODE_ENV=production");
  }
  if (!serverSecret) {
    serverSecret = randomBytes(32);
    console.warn(
      "SERVER_SECRET is not set; using a temporary one (sessions and queued mail will not survive a restart). Generate one with: openssl rand -base64 32 | tr '+/' '-_' | tr -d '='",
    );
  }

  const port = readPositiveIntegerSetting(environment, "PORT", 3000);
  if (port > 65_535) throw new Error("PORT must be a whole number from 1 to 65535");

  const smtpUrl = environment["SMTP_URL"];
  const mailFrom = environment["MAIL_FROM"];
  if (production && (!smtpUrl?.trim() || !mailFrom?.trim()))
    throw new Error("SMTP_URL and MAIL_FROM are required when NODE_ENV=production");
  if (!smtpUrl || !mailFrom) console.warn("SMTP_URL is not set; emails are kept in memory (development only).");

  const nodeAddress = readNodeAddress(environment["SCRATCH_NODE_ADDRESS"]);
  const valkeyUrl = readValkeyUrl(environment["SCRATCH_VALKEY_URL"]);
  const sharedFiles = readListStorage(environment["LIST_STORAGE_URL"]);

  return {
    restartOnIntakeFailure: environment["RESTART_ON_INTAKE_FAILURE"] === "1",
    ...(environment["SCRATCH_LOG_SHARD_HEALTH"] === "1" ? { scratchLogShardHealth: true } : {}),
    ...(nodeAddress ? { scratchNodeAddress: nodeAddress } : {}),
    scratchCopies: readPositiveIntegerSetting(environment, "SCRATCH_COPIES", 1),
    config,
    plugins: pluginUrls(environment["SERVER_PLUGINS"]),
    databaseUrl: environment["DATABASE_URL"] ?? "postgres://petitions:petitions@localhost:5432/petitions",
    ...(valkeyUrl ? { scratchValkeyUrl: valkeyUrl } : {}),
    ...(environment["PUBLIC_DATABASE_URL"] ? { publicDatabaseUrl: environment["PUBLIC_DATABASE_URL"] } : {}),
    pools: {
      main: readPositiveIntegerSetting(environment, "MAIN_POOL_MAX", 10),
      public: readPositiveIntegerSetting(environment, "PUBLIC_POOL_MAX", 10),
    },
    serverSecret,
    brand,
    text,
    mailer:
      smtpUrl && mailFrom
        ? createSmtpMailer({ url: smtpUrl, from: mailFrom, images: emailImages(brand) })
        : createCaptureMailer(),
    ...(sharedFiles && { sharedFiles }),
    production,
    trustProxy: proxyTrust(environment["TRUST_PROXY"]),
    port,
    host: environment["HOST"] ?? "127.0.0.1",
    schedulerIntervalMilliseconds: 60_000,
    shutdownGraceMilliseconds: readPositiveIntegerSetting(environment, "SHUTDOWN_GRACE_SECONDS", 25) * 1000,
  };
}

/**
 * TRUST_PROXY: unset, empty or 0 trusts no proxy; 1, one on a loopback or private address; a comma-separated
 * list of addresses and networks, only those.
 */
function proxyTrust(value: string | undefined): ProxyTrust {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0 || (entries.length === 1 && entries[0] === "0")) return false;
  if (entries.length === 1 && entries[0] === "1") return true;
  return proxyList(entries);
}

/** Whether reads come from a replica of main (`PUBLIC_DATABASE_URL`) rather than main itself. */
export const usesPublicReplica = ({ databaseUrl, publicDatabaseUrl }: ServerSettings) =>
  publicDatabaseUrl !== undefined && publicDatabaseUrl !== databaseUrl;

/** The session settings of a pool on main: with a read replica, a commit waits until the replica has applied it. */
export const mainSessionSettings = (settings: ServerSettings) =>
  usesPublicReplica(settings) ? { synchronous_commit: "remote_apply" } : {};

/** Checks that the settings one needs are given with it, before anything connects. */
export function checkSettings(settings: ServerSettings): void {
  const { scratchValkeyUrl, publicDatabaseUrl } = settings;
  if (settings.production && !scratchValkeyUrl) throw new Error("SCRATCH_VALKEY_URL is required for production");
  const nodeAddress = settings.scratchNodeAddress;
  if (nodeAddress && !scratchValkeyUrl)
    throw new Error("SCRATCH_NODE_ADDRESS needs SCRATCH_VALKEY_URL: a scratch node is a server and its own journal");
  if (nodeAddress?.port === settings.port)
    throw new Error("SCRATCH_NODE_ADDRESS needs a port other than PORT: the link is not served to the public");
  if ((settings.scratchCopies ?? 1) > 1 && !scratchValkeyUrl)
    throw new Error("SCRATCH_COPIES needs SCRATCH_VALKEY_URL: the copies are kept on scratch nodes");
  if (publicDatabaseUrl && !scratchValkeyUrl)
    throw new Error("PUBLIC_DATABASE_URL needs SCRATCH_VALKEY_URL: public pages read the committed publication");
}
