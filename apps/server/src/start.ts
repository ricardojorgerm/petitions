// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Boot, shared by the server and the local demo: databases, HTTP, scheduler, clean shutdown. */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import {
  connect,
  createPostgresStorage,
  migrate,
  REQUEST_BOUNDS,
  synchronousStandbyNames,
  type Sql,
} from "@petitions/adapter-postgres";
import {
  alertWhenRelayDown,
  buildTreesWith,
  capacityAlertLine,
  configNotInForce,
  reportAlertLine,
  schedulerTick,
  sendDueEmails,
  sweepSharedLists,
  today,
} from "@petitions/core";
import { loadServerPlugins } from "./plugins.ts";
import { createApp } from "./app.ts";
import { buildDependencies, createCachedReadinessCheck } from "./dependencies.ts";
import type { AppEnvironment } from "./http.ts";
import { loadRegionPack } from "./region.ts";
import { watchIntake } from "./intake-health.ts";
import { errorName } from "./error-text.ts";
import { buildTreeOffThread, heavyWork, readTree } from "./heavy-work.ts";
import { dailyAlerts, every, singleFlight, tolerated, withDeadline } from "./periodic.ts";
import { leaveScratch, startScratch, type ScratchRuntime } from "./scratch/runtime.ts";
import { checkSettings, mainSessionSettings, usesPublicReplica, type ServerSettings } from "./server-settings.ts";
import { everyNamedStandbyRequired } from "./synchronous-standbys.ts";
import { warnUnlessStandbyOfMain } from "./databases.ts";

export { checkSettings, settingsFromEnvironment, type ServerSettings } from "./server-settings.ts";

interface RunningServer {
  app: Hono<AppEnvironment>;
  /** Stops taking requests, finishes those in flight and the running scheduler job, then closes the pools. */
  stop(): Promise<void>;
}

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

interface Shutdown {
  server: Server;
  stopTimers: readonly (() => void)[];
  /** The calls that finish before the pools close. */
  inFlight: readonly (Promise<unknown> | undefined)[];
  modules: Awaited<ReturnType<typeof loadServerPlugins>>;
  mailer: ServerSettings["mailer"];
  /** Closed before the pools: its lease is given back in main. */
  scratch: ScratchRuntime | undefined;
  pools: readonly Sql[];
  graceMilliseconds: number;
}

/** Stops taking requests, lets the work in flight finish for the grace period, then closes what is left. */
async function shutDown({
  server,
  stopTimers,
  inFlight,
  modules,
  mailer,
  scratch,
  pools,
  graceMilliseconds,
}: Shutdown) {
  for (const stopTimer of stopTimers) stopTimer();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Idle keep-alive connections would hold the close open; busy ones finish their request first.
  server.closeIdleConnections();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const drained = Promise.allSettled([closed, ...inFlight]).then(async (outcomes) => {
    for (const outcome of outcomes)
      if (outcome.status === "rejected")
        console.error(`shutdown: work in flight failed (${errorName(outcome.reason)})`);
    await modules.stop();
  });
  let timedOut = false;
  try {
    await Promise.race([
      drained.catch(() => console.error("plugin shutdown failed")),
      new Promise<void>((resolve) => {
        deadline = setTimeout(() => {
          timedOut = true;
          server.closeAllConnections();
          resolve();
        }, graceMilliseconds);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    // Out of time, the modules have not been told to stop yet: they are told now, and given a moment,
    // since they hold timers and connections of their own. (Stopping twice is one stop.)
    if (timedOut)
      await Promise.race([
        modules.stop().catch(() => console.error("plugin shutdown failed")),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
      ]);
    mailer.close?.();
    await heavyWork.close();
    await scratch?.close().catch(() => console.error("scratch node shutdown failed"));
    // Force any remaining transactions to roll back once the shared drain deadline expires. Every
    // pool is closed whatever another one answers.
    await Promise.allSettled(pools.map((pool) => pool.end({ timeout: 0 })));
  }
}

export async function startServer(settings: ServerSettings): Promise<RunningServer> {
  checkSettings(settings);
  buildTreesWith(buildTreeOffThread, readTree);
  const { config, mailer } = settings;
  const region = await loadRegionPack(config.site.region);
  const sql = connect(settings.databaseUrl, {
    max: settings.pools.main,
    settings: { ...REQUEST_BOUNDS, ...mainSessionSettings(settings) },
  });
  const pools: Sql[] = [sql];
  let scratch: ScratchRuntime | undefined;
  let plugins: Awaited<ReturnType<typeof loadServerPlugins>> | undefined;
  try {
    await migrate(sql);
    if (usesPublicReplica(settings)) {
      if (!everyNamedStandbyRequired(await synchronousStandbyNames(sql)))
        throw new Error(
          "PUBLIC_DATABASE_URL needs synchronous_standby_names on main naming the read replica, with every named standby required",
        );
    }
    const storage = createPostgresStorage(sql);

    const dependencies = await buildDependencies({
      config,
      region,
      storage,
      serverSecret: settings.serverSecret,
      mailer,
      trustProxy: settings.trustProxy,
      ...(settings.assets ? { assets: settings.assets } : {}),
      ...(settings.sharedFiles ? { sharedFiles: settings.sharedFiles } : {}),
      ...(settings.brand ? { brand: settings.brand } : {}),
      ...(settings.text ? { text: settings.text } : {}),
    });
    dependencies.actualClock = dependencies.context.clock;
    if (settings.scratchValkeyUrl)
      scratch = await startScratch(settings, settings.scratchValkeyUrl, { sql, pools, dependencies });
    const publicSql = scratch?.publicSql;
    if (publicSql && usesPublicReplica(settings)) await warnUnlessStandbyOfMain(sql, publicSql);

    let draining = false;
    const databases = createCachedReadinessCheck(async () => {
      const results = await Promise.allSettled([sql`select 1`, ...(publicSql ? [publicSql`select 1`] : [])]);
      return results.every((result) => result.status === "fulfilled");
    });
    dependencies.ready = async () => !draining && databases.check();
    const modules = await loadServerPlugins(settings.plugins ?? [], { dependencies, sql });
    plugins = modules;
    if (settings.production) dependencies.keepPagesSeconds = 60;
    const app = createApp(dependencies, (line) => console.error(line), {
      registerExtraRoutes: (app) => {
        modules.routes(app);
        settings.routes?.(app);
      },
      sessionPaths: modules.sessionPaths,
    });

    // The scheduler ticks every interval and each job decides whether its slot is due. The advisory lock keeps one
    // runner per cluster, and a tick still running here is never overlapped (`singleFlight`).
    const alertDaily = dailyAlerts(
      [() => reportAlertLine(dependencies.context), () => capacityAlertLine(dependencies.context)],
      (line) => dependencies.alert(line),
    );
    const schedule = tolerated("scheduler failed", () => schedulerTick(dependencies.context), undefined);
    const tickModules = tolerated("plugin tick failed", () => modules.tick(), undefined);
    // A limit changed on another instance applies here within a minute.
    const refreshLimits = tolerated("limits refresh failed", () => dependencies.refreshLimits(), undefined);
    const runTick = async () => {
      await schedule();
      await tickModules();
      await refreshLimits();
      await alertDaily(today(dependencies.context));
    };
    // A tick publishes a slot, so one still running a slot later is behind: the operator is told, and no other starts.
    const tickTask = singleFlight(
      withDeadline(
        runTick,
        () => dependencies.context.settings().slotMinutes * 60_000,
        () => dependencies.alert("scheduler-tick-overdue"),
      ),
      () => draining,
      "scheduler tick failed",
      () => undefined,
    );
    const tick = async () => {
      tickTask.run();
      await tickTask.current;
    };
    await tick();
    // The file's values that are not the ones in force: said once at start, never refused.
    const notInForce = tolerated("config check failed", () => configNotInForce(dependencies.context), []);
    for (const line of await notInForce()) console.warn(line);
    if (scratch) {
      // Instances that start together: the one holding the scheduler publishes first, and the others, whose
      // tick did nothing, wait for its marker here, ticking again in case that instance went away.
      const published = async () => {
        return (await storage.publicationCutoff()).getTime() !== 0;
      };
      for (let waited = 0; !(await published()); waited += 1_000) {
        if (waited >= 30_000) throw new Error("initial publication failed; refusing to serve an empty projection");
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await tick();
      }
      if (!dependencies.assets.entries["semaphore-wasm"]?.file.includes(`/semaphore-${config.treeDepth}-`))
        throw new Error("built prover artifacts do not match configured treeDepth; rebuild the image");
    }

    const server = serve({ fetch: app.fetch, port: settings.port, hostname: settings.host }, () =>
      console.log(`listening on ${settings.port}`),
    ) as Server;
    // Longer than a proxy's own keep-alive to us (often 60-90 s), so it never reuses a connection we just closed
    // (a sporadic 502); the headers' limit must exceed it.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    const logShardHealth = tolerated("scratch health log failed", async () => scratch?.logShardHealth?.(), undefined);
    // Mail goes on its own, never in the round before listening: a slow relay holds up no other work, and a
    // stop ends the batch after the message in flight, so it is deleted before the pools close.
    const relayMailer = alertWhenRelayDown(mailer, (line) => dependencies.alert(line));
    const mailTask = singleFlight(
      () => sendDueEmails(dependencies.context, relayMailer, () => draining),
      () => draining,
      "mail batch failed",
      () => undefined,
    );
    // Ended lists' files are removed on their own too, outside the scheduler's lock: a slow store holds up nothing.
    const { sharedFiles } = dependencies.context;
    const sweepTask =
      sharedFiles &&
      singleFlight(
        () => sweepSharedLists(dependencies.context, sharedFiles),
        () => draining,
        "shared-list sweep failed",
        () => undefined,
      );
    const stopTimers = [
      every(settings.schedulerIntervalMilliseconds, () => {
        void tick();
        mailTask.run();
        sweepTask?.run();
        void logShardHealth();
      }),
    ];

    // The node's one reconcile step: at start, and every few seconds from then on.
    const node = scratch?.node;
    const reconcileTask =
      node &&
      singleFlight(
        () => node.reconcile(),
        () => draining,
        "scratch reconcile failed",
        (_round, recovered) => {
          if (recovered) console.log("scratch reconcile resumed");
        },
      );
    reconcileTask?.run();
    if (reconcileTask) stopTimers.push(every(5_000, () => reconcileTask.run()));

    let stopping: Promise<void> | undefined;
    // A signal ends the process once this server has drained. Stopping removes the handler first, so after
    // a stop and a new start only the new server's handler is left to exit the process.
    const onSignal = () =>
      void stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    const stop = () =>
      (stopping ??= (async () => {
        for (const signal of SIGNALS) process.off(signal, onSignal);
        // Before anything stops: the node hands its shards over while this server still serves and publishes.
        if (scratch) await leaveScratch(scratch.node);
        draining = true;
        await shutDown({
          server,
          stopTimers,
          inFlight: [tickTask.current, mailTask.current, sweepTask?.current, reconcileTask?.current],
          modules,
          mailer,
          scratch,
          pools,
          graceMilliseconds: settings.shutdownGraceMilliseconds,
        });
      })());
    for (const signal of SIGNALS) process.once(signal, onSignal);
    if (settings.restartOnIntakeFailure) {
      stopTimers.push(
        watchIntake(settings.port, () => {
          if (stopping) return;
          console.error("intake unavailable for three consecutive checks, stopping for restart");
          // Unlike a Docker stop, this shutdown has no external deadline if a dependency hangs.
          setTimeout(() => process.exit(1), 90_000).unref();
          void stop().then(
            () => process.exit(1),
            () => process.exit(1),
          );
        }),
      );
    }
    return { app, stop };
  } catch (error) {
    await plugins?.stop().catch(() => undefined);
    await scratch?.close().catch(() => undefined);
    await Promise.allSettled(pools.map((pool) => pool.end({ timeout: 0 })));
    throw error;
  }
}
