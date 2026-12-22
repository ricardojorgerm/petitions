// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Route inventory and unauthenticated/unworked protection invariants across every registered route. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { memorySharedFiles } from "@petitions/test-helpers/integration/shared-files";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp, createSubApps } from "../src/app.ts";
import { ACCOUNT_API, BODIES, SITE_API, sitePages, type ApiTable } from "../src/security/route-policy.ts";

const ORIGIN = "https://peticoes.test";
const PRIVACY_PAGES = new Set([
  "GET /retirar",
  "GET /confirmar",
  "GET /criar",
  "GET /denunciar",
  "GET /:slug/assinar",
  "GET /:slug/retirar",
]);
const PASSKEY_HELP_ONLY = new Set(["GET /conta", "GET /autor/:id/lista", "GET /autor/:id/gerir"]);

describe("every route's protection", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let subApps: ReturnType<typeof createSubApps>;
  let parameters: Record<string, string>;

  beforeAll(async () => {
    harness = await createHarness({ rateLimits: { requestsPerIpPerMinute: 1_000, proofOfWorkBits: 2 } });
    const petition = await publish(harness, await registerMember(harness), { slug: "route-table" });
    parameters = { slug: petition.slug, id: petition.petitionId };
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      sharedFiles: memorySharedFiles(),
      assets: {
        entries: new Proxy({}, { get: (_, name) => ({ file: `${String(name)}.js`, integrity: "sha384-test" }) }),
        style: "sha384-test",
      },
    });
    subApps = createSubApps(dependencies);
  });
  afterAll(() => harness.close());

  const registered = () =>
    [...subApps.account.routes, ...subApps.site.routes]
      .filter((route) => route.method !== "ALL" && !route.path.endsWith("*"))
      .map((route) => `${route.method} ${route.path}`)
      .filter((route, index, all) => all.indexOf(route) === index);

  async function request(method: string, path: string, bodyKind: keyof typeof BODIES = "json") {
    const app = createApp(dependencies);
    const write = method !== "GET" && method !== "HEAD";
    const response = await app.request(path, {
      method,
      headers: write ? { origin: ORIGIN, "content-type": BODIES[bodyKind].type, "content-length": "2" } : {},
      ...(write ? { body: "{}" } : {}),
    });
    const html = method === "GET" ? await response.text() : "";
    return { status: response.status, html };
  }

  it("enforces session, proof-of-work, same-origin, HEAD parity, and privacy/passkey scripts on every route", async () => {
    const api: ApiTable = { ...ACCOUNT_API, ...SITE_API };
    for (const route of registered()) {
      const [method, pattern] = route.split(" ") as [string, string];
      const path = pattern.replace(/:([^/]+)/g, (_, name: string) => parameters[name] ?? "x");
      const policy = api[route as keyof ApiTable];
      const { status, html } = await request(method, path, policy?.body);

      expect(status, `${route} must not 5xx`).toBeLessThan(500);
      if (method === "GET") expect((await request("HEAD", path)).status, `HEAD ${pattern}`).toBe(status);

      const needsWork = Boolean(policy && ("own" in policy || policy.work)) || route === "POST /:slug/autor/contacto";
      if (needsWork) {
        expect(status, `${route} requires proof of work`).toBe(429);
      } else if (route in ACCOUNT_API && !pattern.startsWith("/api/auth/")) {
        expect(status, `${route} requires session`).toBe(401);
      } else if (route === "GET /api/shared/:fileId/parts/:n") {
        expect(status, `${route} requires same-origin fetch`).toBe(403);
      }

      if (PRIVACY_PAGES.has(route)) {
        expect(status, route).toBe(200);
        expect(html, `${route} carries device-privacy-script`).toContain('id="device-privacy-script"');
        expect(html, `${route} carries passkey-help`).toContain('id="passkey-help"');
      } else if (PASSKEY_HELP_ONLY.has(route)) {
        expect(status, route).toBe(200);
        expect(html, `${route} carries passkey-help`).toContain('id="passkey-help"');
        expect(html, `${route} omits device-privacy-script`).not.toContain('id="device-privacy-script"');
      } else if (method === "GET") {
        expect(html, `${route} omits device-privacy-script`).not.toContain('id="device-privacy-script"');
      }
    }
  });

  it("has a policy row for every route the app registers", () => {
    const tables = { account: ACCOUNT_API, site: { ...SITE_API, ...sitePages(portugal.guidePath) } } as const;
    const unlisted = (["account", "site"] as const).flatMap((name) =>
      subApps[name].routes
        .filter((route) => route.method !== "ALL" && !route.path.endsWith("*"))
        .map((route) => `${route.method} ${route.path}`)
        .filter((route) => !(route in tables[name])),
    );
    expect(registered().length).toBeGreaterThan(100);
    expect(unlisted).toEqual([]);
  });
});
