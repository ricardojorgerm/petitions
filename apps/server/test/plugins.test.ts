// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Sql } from "@petitions/adapter-postgres";
import type { ServerDependencies } from "../src/dependencies.ts";
import { addMessages, loadServerPlugins, pluginUrls } from "../src/plugins.ts";
import type { AppEnvironment } from "../src/http.ts";

const context = { dependencies: {} as ServerDependencies, sql: {} as Sql };
describe("optional server modules", () => {
  it("defaults to no plugins and accepts only explicit local file URLs", async () => {
    expect(pluginUrls()).toEqual([]);
    for (const value of [
      "./module.ts",
      "file:relative.ts",
      "https://example.test/module.js",
      "file://remote/module.js",
      "file:///module.js?x=1",
      "file:///a.ts,",
    ])
      expect(() => pluginUrls(value)).toThrow(`SERVER_PLUGINS must contain absolute local file URLs, not "`);
    expect(() => pluginUrls("file:///a.ts,file:///a.ts")).toThrow(/duplicate/);
    const importer = vi.fn();
    const loaded = await loadServerPlugins([], context, importer);
    await loaded.tick();
    await loaded.stop();
    expect(importer).not.toHaveBeenCalled();
  });
  it("sets up in order, registers routes, ticks and stops once in reverse order", async () => {
    const calls: string[] = [];
    const loaded = await loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async (url) => ({
      default: {
        id: url,
        setup: (received: typeof context) => {
          expect(received).toBe(context);
          calls.push(`setup ${url}`);
          return {
            routes: (app: Hono<AppEnvironment>) => {
              app.get(`/${url.includes("a.ts") ? "a" : "b"}`, (c) => c.text("extension"));
            },
            tick: async () => {
              calls.push(`tick ${url}`);
            },
            stop: async () => {
              calls.push(`stop ${url}`);
            },
          };
        },
      },
    }));
    const app = new Hono<AppEnvironment>();
    loaded.routes(app);
    expect(await (await app.request("/a")).text()).toBe("extension");
    await loaded.tick();
    await Promise.all([loaded.stop(), loaded.stop()]);
    expect(calls).toEqual([
      "setup file:///a.ts",
      "setup file:///b.ts",
      "tick file:///a.ts",
      "tick file:///b.ts",
      "stop file:///b.ts",
      "stop file:///a.ts",
    ]);
  });
  it("collects the routes that read the session, and refuses a list that is not API paths of its own", async () => {
    const runtimes: Record<string, { sessionPaths?: unknown }> = {
      "file:///a.ts": { sessionPaths: ["/api/first", "/api/first-module/own"] },
      "file:///b.ts": {},
      "file:///c.ts": { sessionPaths: ["/api/third"] },
    };
    const load = (urls: string[]) =>
      loadServerPlugins(urls, context, async (url) => ({ default: { id: url, setup: () => runtimes[url] } }));
    expect((await load(Object.keys(runtimes))).sessionPaths).toEqual([
      "/api/first",
      "/api/first-module/own",
      "/api/third",
    ]);
    for (const sessionPaths of [
      "/api/first",
      ["/"],
      ["/pages/account"],
      ["/api/"],
      ["/api/a?b"],
      ["/api/a//b"],
      ["/api/a/"],
      [7],
      // The site's anonymous and public routes never read the session.
      ["/api/submissions"],
      ["/api/petitions"],
      ["/api/tickets/keys"],
    ]) {
      runtimes["file:///d.ts"] = { sessionPaths };
      await expect(load(["file:///d.ts"])).rejects.toThrow("invalid server plugin runtime");
    }
  });
  it("adds a module's messages to the catalogs translators already hold, and takes them back", () => {
    const portuguese = { "nav.account": "A minha conta" };
    const locales: Record<string, Record<string, string>> = { "pt-PT": portuguese };
    const undo = addMessages(locales, {
      "pt-PT": { "nav.account": "Conta", "module.title": "Módulo" },
      // Not a language of this site.
      en: { "module.title": "Module" },
    });
    // The same object, changed: a translator made earlier reads the module's strings.
    expect(locales["pt-PT"]).toBe(portuguese);
    expect(portuguese).toEqual({ "nav.account": "Conta", "module.title": "Módulo" });
    expect(locales["en"]).toBeUndefined();
    undo();
    expect(portuguese).toEqual({ "nav.account": "A minha conta" });
  });
  it("attempts every scheduled hook before reporting failures", async () => {
    const calls: string[] = [];
    const failure = new Error("scheduled failure");
    const loaded = await loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async (url) => ({
      default: {
        id: url,
        setup: () => ({
          tick: async () => {
            calls.push(url);
            if (url.endsWith("a.ts")) throw failure;
          },
        }),
      },
    }));
    await expect(loaded.tick()).rejects.toMatchObject({ errors: [failure] });
    expect(calls).toEqual(["file:///a.ts", "file:///b.ts"]);
  });
  it("rolls back initialized modules when a later setup fails", async () => {
    const stop = vi.fn(async () => {});
    await expect(
      loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async (url) => ({
        default: {
          id: url,
          setup: () => {
            if (url.endsWith("b.ts")) throw Error("setup failed");
            return { stop };
          },
        },
      })),
    ).rejects.toThrow("setup failed");
    expect(stop).toHaveBeenCalledOnce();
  });
  it("refuses routes registered later: a module whose routes return a promise fails at start, not silently", async () => {
    const loaded = await loadServerPlugins(["file:///late.ts"], context, async () => ({
      default: { id: "late", setup: () => ({ routes: () => Promise.reject(new Error("registered too late")) }) },
    }));
    expect(() => loaded.routes(new Hono<AppEnvironment>())).toThrow("registers its routes at once");
  });
  it("stops a module whose runtime is refused, as well as the ones before it", async () => {
    const stop = vi.fn(async () => {});
    await expect(
      loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async (url) => ({
        default: { id: url, setup: () => (url.endsWith("b.ts") ? { stop, tick: "every minute" } : { stop }) },
      })),
    ).rejects.toThrow("invalid server plugin runtime");
    expect(stop).toHaveBeenCalledTimes(2);
  });
  it("attempts every cleanup even if one rejects and rejects duplicate ids", async () => {
    const stop = vi.fn(async () => {
      throw Error("stop failed");
    });
    const loaded = await loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async (url) => ({
      default: { id: url, setup: () => ({ stop }) },
    }));
    await expect(loaded.stop()).rejects.toThrow("plugin shutdown failed");
    expect(stop).toHaveBeenCalledTimes(2);
    await expect(
      loadServerPlugins(["file:///a.ts", "file:///b.ts"], context, async () => ({
        default: { id: "same", setup: () => ({}) },
      })),
    ).rejects.toThrow(/duplicate/);
    await expect(loadServerPlugins(["file:///a.ts"], context, async () => ({ default: {} }))).rejects.toThrow(
      /invalid/,
    );
  });
});
