// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What each kind of request gets from the app as a whole: static files and probes, the account's API (a module's
 * session routes among it), the public API and pages. Which read the session, which run inside the public read
 * snapshot, which carry the security headers and which may set the page cookies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { registerMember, type Member, sessionCookie } from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("the app's boundaries: which requests read the session, the snapshot and the page cookies", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let member: Member;
  let snapshots = 0;
  /** What the module's routes below saw of the session: an account id, or null. */
  const seen = (c: { get(key: "session"): { accountId: string } | undefined }) =>
    ({ account: c.get("session")?.accountId ?? null }) as const;

  beforeAll(async () => {
    harness = await createHarness();
    member = await registerMember(harness);
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    dependencies.readPublicSnapshot = async (work) => {
      snapshots++;
      return work();
    };
    app = createApp(dependencies, () => {}, {
      registerExtraRoutes: (extra) => {
        extra.get("/api/module/own", (c) => c.json(seen(c)));
        extra.get("/api/module-public", (c) => c.json(seen(c)));
        extra.get("/modulo", (c) => c.html(`<p>${seen(c).account ?? "none"}</p>`));
      },
      sessionPaths: ["/api/module"],
    });
  });
  afterAll(() => harness.close());

  const session = () => sessionCookie(dependencies, member);
  /** The response to one request, and how many times it entered the public snapshot. */
  const ask = async (path: string, init: RequestInit = {}) => {
    const before = snapshots;
    const response = await app.request(path, init);
    return { response, snapshots: snapshots - before };
  };
  const securityHeaders = (response: Response) => ({
    csp: response.headers.get("content-security-policy") !== null,
    referrer: response.headers.get("referrer-policy"),
    nosniff: response.headers.get("x-content-type-options"),
    opener: response.headers.get("cross-origin-opener-policy"),
    resource: response.headers.get("cross-origin-resource-policy"),
    hsts: response.headers.get("strict-transport-security"),
  });
  const SECURED = {
    csp: true,
    referrer: "no-referrer",
    nosniff: "nosniff",
    opener: "same-origin",
    resource: "same-origin",
    hsts: "max-age=63072000",
  };

  it("answers a probe before everything else, with the security headers: no snapshot, no cookie", async () => {
    for (const path of ["/healthz", "/readyz", "/readyz/intake"]) {
      const { response, snapshots: entered } = await ask(`${path}?lang=en`);
      expect(response.status).toBe(200);
      expect(entered).toBe(0);
      expect(securityHeaders(response)).toEqual(SECURED);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(await (await app.request("/healthz")).text()).toBe("ok");
    expect((await app.request("/readyz")).headers.get("cache-control")).toBe("no-store");
  });

  it("serves a static file with the security headers and its cache policy, outside the snapshot", async () => {
    const { response, snapshots: entered } = await ask("/static/style.css?lang=en", {
      headers: { cookie: session() },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(securityHeaders(response)).toEqual(SECURED);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(entered).toBe(0);
    const file = await ask("/static/favicon.svg");
    expect(file.response.status).toBe(200);
    expect(file.snapshots).toBe(0);
    const missing = await ask("/static/nothing-here.js");
    expect(missing.response.status).toBe(404);
    expect(await missing.response.text()).toBe("404");
    expect(missing.response.headers.get("cache-control")).toBeNull();
    expect(missing.snapshots).toBe(0);
  });

  it("reads the session on the account's API, from the live database, and never sets a page cookie there", async () => {
    const without = await ask("/api/account?lang=en");
    expect(without.response.status).toBe(401);
    expect(((await without.response.json()) as { error: string }).error).toBe("session-needed");
    expect(without.response.headers.get("cache-control")).toBe("no-store");
    const signedIn = await ask("/api/account?lang=en", { headers: { cookie: session() } });
    expect(signedIn.response.status).toBe(200);
    expect(signedIn.response.headers.get("cache-control")).toBe("no-store");
    for (const { response, snapshots: entered } of [without, signedIn]) {
      expect(entered).toBe(0);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get("vary")).toBeNull();
      expect(securityHeaders(response)).toEqual(SECURED);
    }
    // An answer in the language asked for, without remembering it.
    const english = await app.request("/api/account/nothing-here?lang=en", { headers: { cookie: session() } });
    expect(english.status).toBe(404);
    expect(await english.json()).toEqual({
      error: "not-found",
      message: "We could not find what you are looking for.",
    });
    // A write needs the site's own origin.
    const foreign = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { origin: "https://elsewhere.test", cookie: session() },
    });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: string }).error).toBe("origin-invalid");
  });

  it("reads the session on a module's named route and nowhere beside it", async () => {
    const own = await ask("/api/module/own", { headers: { cookie: session() } });
    expect(await own.response.json()).toEqual({ account: member.accountId });
    expect(own.snapshots).toBe(0);
    const beside = await ask("/api/module-public", { headers: { cookie: session() } });
    expect(await beside.response.json()).toEqual({ account: null });
    expect(beside.snapshots).toBe(1);
  });

  it("never gives a public route the session, a valid cookie sent or not", async () => {
    const api = await ask("/api/module-public", { headers: { cookie: session() } });
    expect(await api.response.json()).toEqual({ account: null });
    const page = await ask("/modulo", { headers: { cookie: session() } });
    expect(await page.response.text()).toBe("<p>none</p>");
    expect(page.snapshots).toBe(1);
  });

  it("runs a module's middleware only in the sub-app its path belongs to", async () => {
    const marked = createApp(dependencies, () => {}, {
      registerExtraRoutes: (extra) => {
        // Registered for the whole API, outside the module's session path: the public site's API only.
        extra.use("/api/*", async (c, next) => {
          await next();
          c.header("x-module-public", "ran");
        });
        extra.use("/api/module/*", async (c, next) => {
          await next();
          c.header("x-module-account", "ran");
        });
        extra.get("/api/module/own", (c) => c.json(seen(c)));
        extra.get("/api/module-public", (c) => c.json(seen(c)));
      },
      sessionPaths: ["/api/module"],
    });
    const ran = async (path: string) => {
      const response = await marked.request(path, { headers: { cookie: session() } });
      return [response.headers.get("x-module-public"), response.headers.get("x-module-account")];
    };
    expect(await ran("/api/module-public")).toEqual(["ran", null]);
    expect(await ran("/api/module/own")).toEqual([null, "ran"]);
    expect(await ran("/api/account")).toEqual([null, null]);
    expect(await ran("/")).toEqual([null, null]);
  });

  it("reads the public API inside the snapshot, with its headers, and never sets a page cookie there", async () => {
    dependencies.completeThrough = () => "2026-10-25T10:00:00.000Z";
    try {
      const { response, snapshots: entered } = await ask("/api/clock?lang=en", { headers: { cookie: session() } });
      expect(response.status).toBe(200);
      expect(entered).toBe(1);
      expect(response.headers.get("x-petitions-complete-through")).toBe("2026-10-25T10:00:00.000Z");
      expect(response.headers.get("x-petitions-counts")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get("vary")).toBeNull();
      expect(securityHeaders(response)).toEqual(SECURED);
    } finally {
      delete dependencies.completeThrough;
    }
    dependencies.provisionalCounts = () => true;
    try {
      const { response } = await ask("/api/transparency");
      expect(response.headers.get("x-petitions-counts")).toBe("provisional");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-petitions-complete-through")).toBeNull();
    } finally {
      delete dependencies.provisionalCounts;
    }
    const missing = await ask("/api/nothing-here");
    expect(missing.response.status).toBe(404);
    expect(await missing.response.json()).toEqual({ error: "not-found", message: "Não encontrámos o que procura." });
    expect(missing.snapshots).toBe(1);
  });

  it("issues the anonymous challenges from the live database, and keeps anonymous writes out of the snapshot", async () => {
    for (const path of ["/api/withdrawals/challenge", "/api/reports/challenge"]) {
      const { response, snapshots: entered } = await ask(path, { method: "POST", headers: { origin: ORIGIN } });
      expect(response.status).toBe(200);
      expect(entered).toBe(0);
    }
    const write = await ask("/api/slugs/check", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ slug: "uma-peticao" }),
    });
    expect(write.response.status).toBe(200);
    expect(write.snapshots).toBe(0);
    const foreign = await ask("/api/slugs/check", {
      method: "POST",
      headers: { origin: "https://elsewhere.test", "content-type": "application/json" },
      body: JSON.stringify({ slug: "uma-peticao" }),
    });
    expect(foreign.response.status).toBe(403);
    expect(((await foreign.response.json()) as { error: string }).error).toBe("origin-invalid");
  });

  it("answers HEAD on a public page as its GET, inside the snapshot, without setting a cookie", async () => {
    const { response, snapshots: entered } = await ask("/?lang=en", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(entered).toBe(1);
    expect(await response.text()).toBe("");
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("vary")).toBe("Cookie, Accept-Language");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(securityHeaders(response)).toEqual(SECURED);
  });

  it("reveals an author's contact inside the snapshot", async () => {
    const { response, snapshots: entered } = await ask("/u/nobody-here/contacto", {
      method: "POST",
      headers: { origin: ORIGIN },
    });
    expect(response.status).toBe(404);
    expect(entered).toBe(1);
    const large = await ask("/u/nobody-here/contacto", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: "x=".padEnd(2_000, "y"),
    });
    expect(large.response.status).toBe(413);
    // Any other write to a page is no reveal.
    expect((await ask("/u/nobody-here", { method: "POST", headers: { origin: ORIGIN } })).snapshots).toBe(0);
  });

  it("sets the language cookie on a document a person opens, and only there", async () => {
    const { response, snapshots: entered } = await ask("/?lang=en");
    expect(response.status).toBe(200);
    expect(entered).toBe(1);
    expect(response.headers.getSetCookie()).toEqual([
      "lang=en; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax",
    ]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("Cookie, Accept-Language");
    expect(await response.text()).toContain('lang="en"');
    // A language the site does not offer, or a demo-notice close when no notice is shown, is not remembered.
    expect((await app.request("/?lang=xx")).headers.getSetCookie()).toEqual([]);
    expect((await app.request("/?aviso=fechar")).headers.getSetCookie()).toEqual([]);
    // Neither an image or a file a page loads nor the API takes it as a preference.
    for (const path of [
      "/site.webmanifest?lang=en",
      "/x/partilhar/qr.png?lang=en",
      "/x/documento.json?lang=en",
      "/api/clock?lang=en",
      "/api/petitions?lang=en",
    ])
      expect((await app.request(path)).headers.getSetCookie(), path).toEqual([]);
  });
});
