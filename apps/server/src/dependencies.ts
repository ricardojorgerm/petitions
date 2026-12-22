// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Everything the HTTP layer needs, built once at boot (start.ts) or by tests.
 */
import { minifyCss } from "./build/minify-css.ts";
import { sriHash } from "./build/sri.ts";
import { confirmationEmailHtml, confirmationEmailText } from "./views/email.ts";
import type { BrandFiles } from "./brand-files.ts";
import type { SiteText } from "./site-text.ts";
import { existsSync, readFileSync } from "node:fs";
import {
  applyEpochProtocol,
  automatedUnpublish,
  bootSettings,
  createSettingsCell,
  PublicEpochCache,
  withSettings,
  type AutomatedCategory,
  type ModerationCategory,
  createTranslator,
  formatLocale,
  currentLimits,
  directIntake,
  reportAlertLine,
  siteTimeZone,
  type ProfileValidator,
  type CoreContext,
  type LimitValues,
  type Mailer,
  type Messages,
  type RuntimeSettings,
  type SharedFiles,
  type SiteConfig,
  type Storage,
  type Translator,
} from "@petitions/core";
import type { SplitPublication } from "@petitions/adapter-postgres";
import { randomBytes, randomInteger } from "@petitions/crypto/primitives";
import type { RegionPack } from "@petitions/core";
import { failureRun } from "./periodic.ts";
import { regionPackInfo } from "./region.ts";
import { createSecretBox } from "./security/secret-box.ts";
import { createRateLimiter, policies, type RateLimiter, type RateLimitEndpoint } from "./security/rate-limit.ts";
import { createSessionCodec } from "./security/session.ts";
import { createAssertionVerifier, type RelyingParty } from "./security/webauthn.ts";
import { inTurns, type InTurn } from "@petitions/core/turns";
import type { Asset } from "./views/layout.ts";

export interface AssetManifest {
  entries: Record<string, Asset>;
  style: string;
}

import type { AuthorIdentity } from "@petitions/rendering";
import type { ErrorPage, ProxyTrust } from "./http.ts";

/** A same-origin module or stylesheet a deployment module adds to pages where someone is signed in, with its SRI hash. */
export interface PageExtension {
  script?: { src: string; integrity: string };
  style?: { href: string; integrity: string };
}

/** What an automated check found about one petition, for the administrator. Plain text only. */
interface ModerationSignal {
  category: ModerationCategory | "none";
  summary: string;
  confidence: number;
  day: string;
}

/** Optional automated checks a deployment module provides; the host knows nothing of how they work. */
interface ModerationChecks {
  /** Its findings, newest first, their summaries in `locale`. */
  signals(petitionId: string, locale: string): Promise<ModerationSignal[]>;
  /**
   * Extra lists for the administrator's queue, with the module's own title and help in `locale`. Items are
   * petition ids with an optional plain-text note. The host adds the petition details and the actions.
   */
  lists?(
    locale: string,
  ): Promise<{ id: string; title: string; help: string; items: { petitionId: string; note?: string }[] }[]>;
  /** Takes petitions off one of the module's lists without any decision on them. */
  dismiss?(listId: string, petitionIds: readonly string[]): Promise<void>;
  status(): Promise<{ label: string; healthy: boolean; lastRun: string | null; hiddenToday: number }>;
}

export interface ServerDependencies {
  accountExtensions?: readonly { href: string; labelKey?: string; label?: string }[];
  pageExtensions?: readonly PageExtension[];
  /** After a petition is published; failures are logged and never undo the publication. */
  onPetitionPublished?: ((input: { accountId: string; petitionId: string }) => Promise<void>) | undefined;
  /** After a report or an author's review request is recorded; failures never fail the request. */
  onReportFiled?: ((input: { petitionId: string; reportId: string; fromAuthor: boolean }) => Promise<void>) | undefined;
  moderationChecks?: ModerationChecks | undefined;
  /**
   * Hide a public petition for review, logged as automated,
   * within the site's daily cap, and never after a person has decided on it.
   */
  hideForReview(input: {
    petitionId: string;
    category: AutomatedCategory;
    expectedRevision: number;
    checkId: string;
  }): ReturnType<typeof automatedUnpublish>;
  validateProfile?: ProfileValidator | undefined;
  resolveAuthorContact?:
    ((input: { accountId: string; petitionId?: string }) => Promise<string | undefined>) | undefined;
  resolveAuthorIdentity?:
    ((input: { accountId: string; petitionId?: string }) => Promise<AuthorIdentity | undefined>) | undefined;
  actualClock?: CoreContext["clock"];
  publicContext?: CoreContext;
  readPublicSnapshot?: SplitPublication["readSnapshot"];
  /** Set with the pages (routes/pages.ts). */
  errorPage?: ErrorPage;
  /** How long a finished page is kept (kept-pages.ts); unset, each request draws its own. */
  keepPagesSeconds?: number;
  provisionalCounts?: () => boolean;
  completeThrough?: () => string | undefined;
  config: SiteConfig;
  region: RegionPack;
  context: CoreContext;
  /**
   * The message catalogs, as loaded (a module may add to them in place). The email-wait strings in them are
   * templates: `emailWaitMessages` and the translators fill them in.
   */
  locales: Record<string, Messages>;
  /** `locale` when the site offers it, else the site's default: what a text then wholly speaks, dates included. */
  offeredLocale(locale: string): string;
  /** The email-wait strings in `locale`, formatted from the slot length in force when asked. */
  emailWaitMessages(locale: string): Messages;
  /** A translator for `locale` whose email-wait strings follow the slot length in force. */
  translator(locale: string): Translator;
  relyingParty: RelyingParty;
  sessions: ReturnType<typeof createSessionCodec>;
  rateLimiter: RateLimiter<RateLimitEndpoint>;
  /**
   * The turn an anonymous write's service waits for: as many run at once as main runs transactions, and as many
   * again may wait. Under more load than that a request is refused (`Busy`) before any work is done for it.
   */
  writeTurn: InTurn;
  /**
   * Reads the administrator's limits and the current epoch's parameters again (after a change, and on every
   * scheduler run), into a new snapshot of the context's settings.
   */
  refreshLimits(): Promise<void>;
  mailer: Mailer;
  assets: AssetManifest;
  /** The operator's logo and name typeface, where the config names them. */
  brand: BrandFiles;
  /** The site's own texts, by language, where the config names files of them. */
  text: SiteText;
  trustProxy: ProxyTrust;
  /** Removals, kept outside the database and replayed on start. */
  /** Content-free operational alerts (the report queue's `reports-open` line); console.warn by default. */
  alert: (line: string) => void;
  /**
   * Awaits what a module's hook answers (`undefined` when there is no hook). A hook that fails answers `fallback`
   * and alerts once for a run of failures, naming the hook and the error's class and nothing more.
   */
  hook<Answer, Fallback>(
    name: string,
    call: Promise<Answer> | undefined,
    fallback: Fallback,
  ): Promise<Answer | Fallback | undefined>;
  /** Whether this process should get traffic (`/readyz`): false while it shuts down or loses its databases. */
  ready?: () => Promise<boolean>;
  /** Whether this node's scratch journal still serves: one that stopped is restarted, and reads it back. */
  intakeReady?: () => Promise<boolean>;
}

/**
 * After a report or an author's review request is stored. The module hook runs in the background, so it never
 * changes how long the answer takes. The first report into an empty queue alerts at once (the daily alert covers
 * the rest); a failure to describe the queue is an alert of its own, never the answer.
 */
export async function announceReport(
  dependencies: ServerDependencies,
  { queueWasEmpty, ...filed }: { petitionId: string; reportId: string; fromAuthor: boolean; queueWasEmpty: boolean },
): Promise<void> {
  void dependencies.onReportFiled?.(filed).catch(() => dependencies.alert("report-filed-hook-failed"));
  if (queueWasEmpty)
    await reportAlertLine(dependencies.context)
      .then((line) => line && dependencies.alert(line))
      .catch(() => dependencies.alert("report-alert-failed"));
}

const LOCALES_DIRECTORY = new URL("../../../locales/", import.meta.url);
const STATIC_DIRECTORY = new URL("../static/", import.meta.url);

export function loadLocales(locales: readonly string[]): Record<string, Messages> {
  return Object.fromEntries(
    locales.map((locale) => [
      locale,
      JSON.parse(readFileSync(new URL(`${locale}.json`, LOCALES_DIRECTORY), "utf8")) as Messages,
    ]),
  );
}

/** The stylesheet as served (see minify-css.ts), read once. */
let stylesheet: string | undefined;
export function servedStylesheet(): string {
  stylesheet ??= minifyCss(readFileSync(new URL("style.css", STATIC_DIRECTORY), "utf8"));
  return stylesheet;
}

/**
 * The build's manifest of page scripts and their integrity hashes. Before the first build there is none, and
 * pages are served without scripts; a manifest that is there but cannot be read is an error, so a broken
 * build is not served as an unbuilt one.
 */
export function loadAssetManifest(file: URL = new URL("build/manifest.json", STATIC_DIRECTORY)): AssetManifest {
  const style = sriHash(servedStylesheet());
  if (!existsSync(file)) return { entries: {}, style };
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`the asset manifest ${file.pathname} is not JSON: run the build again`, { cause: error });
  }
  const entries = (manifest as { entries?: unknown } | null)?.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries))
    throw new Error(`the asset manifest ${file.pathname} has no entries: run the build again`);
  return { entries: entries as Record<string, Asset>, style };
}

export interface BuildOptions {
  config: SiteConfig;
  region: RegionPack;
  storage: Storage;
  serverSecret: Uint8Array;
  mailer: Mailer;
  trustProxy?: ProxyTrust;
  alert?: (line: string) => void;
  clock?: CoreContext["clock"];
  assets?: AssetManifest;
  /** The list store; without one, lists are not shared as links. */
  sharedFiles?: SharedFiles;
  brand?: BrandFiles;
  text?: SiteText;
}

export async function buildDependencies(options: BuildOptions): Promise<ServerDependencies> {
  const { config, region } = options;
  const secretBox = await createSecretBox(options.serverSecret);
  const relyingParty: RelyingParty = {
    name: config.site.name,
    id: config.site.rpId,
    origin: config.site.origin,
  };
  const locales: Record<string, Record<string, string>> = Object.fromEntries(
    Object.entries(loadLocales(config.site.locales)).map(([locale, messages]) => [locale, { ...messages }]),
  );
  const text = options.text ?? {};
  // The deployment name is a brand chosen by its operator, independent of the UI language; its own texts come last.
  for (const [locale, messages] of Object.entries(locales))
    Object.assign(messages, { "site.name": config.site.name }, text[locale]?.messages);
  const settings = createSettingsCell(bootSettings(config));
  const fallback = locales[config.site.defaultLocale] ?? {};
  const offeredLocale = (locale: string) => (Object.hasOwn(locales, locale) ? locale : config.site.defaultLocale);
  // Formatted when asked, from the slot length then in force: a new epoch may change it while the server runs.
  const emailWaits = new Map<string, Messages>();
  const emailWaitMessages = (locale: string): Messages => {
    const known = offeredLocale(locale);
    const slotMinutes = settings.settings().slotMinutes;
    const key = `${known} ${slotMinutes}`;
    let formatted = emailWaits.get(key);
    if (!formatted) {
      formatted = formatEmailWaits(known, locales[known] ?? fallback, config.windows, slotMinutes);
      emailWaits.set(key, formatted);
    }
    return formatted;
  };
  const translators = new Map<string, Translator>();
  const translator = (locale: string): Translator => {
    let existing = translators.get(locale);
    if (!existing) {
      const base = createTranslator(locale, locales[locale] ?? fallback, fallback);
      existing = {
        ...base,
        t(key, params) {
          const waits = emailWaitMessages(locale);
          return Object.hasOwn(waits, key) ? waits[key]! : base.t(key, params);
        },
      };
      translators.set(locale, existing);
    }
    return existing;
  };
  const context: CoreContext = {
    // Into main at once; a split publication replaces it with scratch (`attachSplitPublication`).
    intake: directIntake,
    config,
    ...settings,
    storage: options.storage,
    publicEpochs: new PublicEpochCache(),
    clock: options.clock ?? { now: () => new Date() },
    random: {
      bytes: randomBytes,
      uuid: () => crypto.randomUUID(),
      integer: randomInteger,
    },
    registry: region.registry,
    secretBox,
    assertions: createAssertionVerifier(options.storage, relyingParty),
    regionPack: regionPackInfo(region),
    renderConfirmationEmail: (link, kind, locale = "") => {
      const t = translator(config.site.locales.includes(locale) ? locale : config.site.defaultLocale);
      return {
        subject: t.t(kind === "withdrawal" ? "email.withdraw.subject" : "email.confirm.subject"),
        text: confirmationEmailText(t, link, kind),
        html: confirmationEmailHtml(t, link, kind, options.brand),
      };
    },
    ...(options.sharedFiles && { sharedFiles: options.sharedFiles }),
  };
  const rateKeyBase = await secretBox.deriveSubkey("rate-limit");
  const { createHmac } = await import("node:crypto");
  // The administrator's per-address rate and time zone, where `today` and the rate limiter read them.
  const adoptLimits = (values: LimitValues) =>
    context.adoptSettings(
      withSettings(context.settings(), {
        timeZone: siteTimeZone(values, region.timeZone),
        requestsPerIpPerMinute: values.requestsPerIpPerMinute,
      }),
    );
  adoptLimits((await currentLimits(context)).values);
  const refreshLimits = async () => {
    await applyEpochProtocol(context);
    adoptLimits((await currentLimits(context)).values);
  };
  let rules = { perMinute: 0, rules: policies(0) };
  const rulesNow = () => {
    const perMinute = context.settings().requestsPerIpPerMinute;
    if (rules.perMinute !== perMinute) rules = { perMinute, rules: policies(perMinute) };
    return rules.rules;
  };
  const alert = options.alert ?? ((line: string) => console.warn(line));
  const hookRuns = new Map<string, ReturnType<typeof failureRun>>();
  const hook: ServerDependencies["hook"] = async (name, call, fallback) => {
    const run = hookRuns.get(name) ?? failureRun(`${name} hook failed`, alert);
    hookRuns.set(name, run);
    try {
      const answer = await call;
      run.succeeded();
      return answer;
    } catch (error) {
      run.failed(error);
      return fallback;
    }
  };
  const rateLimiter = createRateLimiter(
    (endpoint, day) => createHmac("sha256", rateKeyBase).update(`${endpoint}|${day}`).digest(),
    rulesNow,
    Date.now,
    alert,
  );
  return {
    config,
    region,
    context,
    hideForReview: (input) => automatedUnpublish(context, input),
    locales,
    offeredLocale,
    emailWaitMessages,
    translator,
    relyingParty,
    sessions: createSessionCodec(await secretBox.deriveSubkey("session")),
    rateLimiter,
    writeTurn: inTurns(options.storage.transactionsAtOnce, options.storage.transactionsAtOnce),
    refreshLimits,
    mailer: options.mailer,
    assets: options.assets ?? loadAssetManifest(),
    brand: options.brand ?? {},
    text,
    trustProxy: options.trustProxy ?? false,
    alert,
    hook,
  };
}

/** The context public reads go through: the published one under split public reads, else the live one. */
export const publicReadContext = (dependencies: ServerDependencies): CoreContext =>
  dependencies.publicContext ?? dependencies.context;

/** The dependencies with the public reads' context in place of the live one. */
export const publicReads = (dependencies: ServerDependencies): ServerDependencies =>
  dependencies.publicContext ? { ...dependencies, context: dependencies.publicContext } : dependencies;

/**
 * Routes intake through durable scratch and public reads through the committed publication (split storage).
 * One wiring for the server, the local demo and the browser tests.
 */
export function attachSplitPublication(dependencies: ServerDependencies, split: SplitPublication): void {
  const { context } = dependencies;
  let lastPublic: { writer: RuntimeSettings; settings: RuntimeSettings } | undefined;
  const publicSettings = (): RuntimeSettings => {
    const writer = context.settings();
    // The floor and slot length recorded with the cutoff this read sees come from the same snapshot, as a lagging
    // replica may still serve the cutoff before the writer's new epoch. The rest (time zone, rate) is the writer's.
    const previous = lastPublic?.writer === writer ? lastPublic.settings : writer;
    const settings = withSettings(previous, {
      anonymityFloor: split.publicAnonymityFloor() ?? writer.anonymityFloor,
      slotMinutes: split.publicSlotMinutes(),
    });
    lastPublic = { writer, settings };
    return settings;
  };
  // Settings adopted through either context are the writer's: only how a public read sees them differs.
  dependencies.publicContext = {
    ...context,
    storage: split.publicStorage,
    clock: split.publicClock,
    settings: publicSettings,
  };
  context.intake = split.intake;
  dependencies.intakeReady = async () => split.node.serves();
  context.publishClock = () => split.publish(context);
  dependencies.readPublicSnapshot = split.readSnapshot;
  dependencies.provisionalCounts = split.provisionalCounts;
  dependencies.completeThrough = split.completeThrough;
}

/**
 * One probe in flight at a time, even after its caller's deadline. A completed answer is reused for
 * `ttlMilliseconds`. `forget` drops the answer. If the probe is still running after a timeout or invalidation,
 * new callers get "not ready" until it settles.
 */
export function createCachedReadinessCheck(
  probe: () => Promise<boolean>,
  { ttlMilliseconds = 5_000, deadlineMilliseconds = 3_000 } = {},
) {
  let running = false;
  let current: { result: Promise<boolean>; expiresAt?: number } | undefined;
  return {
    check(): Promise<boolean> {
      if (current && (current.expiresAt === undefined || performance.now() < current.expiresAt)) return current.result;
      if (running) return Promise.resolve(false);

      let resolve!: (ready: boolean) => void;
      const result = new Promise<boolean>((done) => (resolve = done));
      const answer: NonNullable<typeof current> = { result };
      current = answer;
      running = true;
      const finish = (ready: boolean) => {
        if (answer.expiresAt !== undefined) return;
        answer.expiresAt = performance.now() + ttlMilliseconds;
        resolve(ready);
      };
      const timer = setTimeout(() => finish(false), deadlineMilliseconds);
      const run = async () => {
        try {
          finish(await probe());
        } catch {
          finish(false);
        } finally {
          clearTimeout(timer);
          running = false;
        }
      };
      void run();
      return result;
    },
    forget(): void {
      current = undefined;
    },
  };
}

/**
 * The email-wait strings of one catalog: the public policy windows only, never a sampled delay or queue
 * state. Each range ends one slot later, at the sending moment after the wait.
 */
function formatEmailWaits(
  locale: string,
  messages: Messages,
  windows: SiteConfig["windows"],
  slotMinutes: number,
): Messages {
  const t = createTranslator(locale, messages);
  const duration = (minutes: number) => {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    const unit = (value: number, name: "hour" | "minute") =>
      new Intl.NumberFormat(formatLocale(locale), { style: "unit", unit: name, unitDisplay: "short" }).format(value);
    return [hours ? unit(hours, "hour") : "", remainder || !hours ? unit(remainder, "minute") : ""]
      .filter(Boolean)
      .join(" ");
  };
  return Object.fromEntries(
    (
      [
        // With no extra wait (`max` 0) the link goes out at the next sending moment, within one slot: `batchOnly`.
        ["sign.email.wait", "sign.email.wait", windows.emailDelayMinutes, "sign.email.waitBatch"],
        // The same sentence for the longer window, for the card shown after "wait longer" was ticked.
        ["sign.email.waitPrivate", "sign.email.wait", windows.emailPrivateDelayMinutes, "sign.email.waitBatch"],
        ["sign.email.privateHint", "sign.email.privateHint", windows.emailPrivateDelayMinutes, undefined],
      ] as const
    ).map(([key, template, range, batchOnly]) => {
      return [
        key,
        t.t(range.max === 0 && batchOnly ? batchOnly : template, {
          min: duration(range.min),
          max: duration(range.max + slotMinutes),
        }),
      ];
    }),
  );
}
