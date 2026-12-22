// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGroupBatch } from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  publish,
  registerMember,
  sign,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { sriHash } from "../src/build/sri.ts";
import { buildDependencies, servedStylesheet } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { staticCacheControl } from "../src/sub-apps/infrastructure.ts";
import { etagMatches } from "../src/public-response.ts";
import { UNIFORM_BODIES } from "../src/uniform.ts";

const FLOOR = 400;

/** Every message key, to catch one printed raw instead of translated. */
const MESSAGE_KEYS = Object.keys(
  JSON.parse(readFileSync(new URL("../../../locales/pt-PT.json", import.meta.url), "utf8")) as Record<string, string>,
).filter((key) => key.includes("."));
const rawKeys = (text: string) =>
  MESSAGE_KEYS.filter((key) => new RegExp(`(^|[\\s>(])${key.replace(/\./g, "\\.")}($|[\\s<).,:])`).test(text));

describe("HTTP: no-oracle responses, cookies, pages", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let author: Member;
  let alice: Member;
  let petition: PublishedPetition;

  beforeAll(async () => {
    harness = await createHarness({ submission: { responseFloorMilliseconds: FLOOR } });
    author = await registerMember(harness);
    alice = await registerMember(harness);
    await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author, { slug: "teste-http" });
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      // This suite checks HTML wiring. Playwright and size checks use the real build.
      assets: {
        entries: {
          help: { file: "help-test.js", integrity: "sha384-test" },
          share: { file: "share-test.js", integrity: "sha384-test" },
          theme: { file: "theme-test.js", integrity: "sha384-test" },
          // Rendered as a template on the pages with the welcome tour, so counts toward their size.
          tour: { file: "tour-test.js", integrity: "sha384-test" },
        },
        style: sriHash(servedStylesheet()),
      },
    });
    app = createApp(dependencies);
  });
  afterAll(() => harness.close());

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://peticoes.test", ...headers },
      body: JSON.stringify(body),
    });

  it("first and repeat submissions from one identity get byte-identical responses, padded to the floor", async () => {
    const responses: { status: number; body: string; headers: string; milliseconds: number }[] = [];
    for (const name of ["Alice Silva", "Alice M. Silva"]) {
      const { body } = await prepareSignature(harness, alice, petition, { fullName: name });
      const started = performance.now();
      const response = await post("/api/submissions", body, { cookie: "s=whatever" });
      responses.push({
        status: response.status,
        body: await response.text(),
        headers: [...response.headers.entries()]
          .filter(([name]) => name !== "date")
          .map(([name, value]) => `${name}:${value}`)
          .sort()
          .join("\n"),
        milliseconds: performance.now() - started,
      });
    }
    expect(responses[0]!.status).toBe(200);
    expect(responses[0]!.body).toBe(UNIFORM_BODIES.submission);
    expect(responses[1]!.body).toBe(responses[0]!.body);
    expect(responses[1]!.headers).toBe(responses[0]!.headers);
    expect(responses[0]!.headers).not.toContain("set-cookie");
    for (const response of responses) expect(response.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
    expect(Math.abs(responses[0]!.milliseconds - responses[1]!.milliseconds)).toBeLessThan(FLOOR);
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(3);
  });

  it("a proof point longer than any field element is a malformed body, like the proof's other fields", async () => {
    const { toBase64Url } = await import("@petitions/crypto");
    const scalar = "1".repeat(78);
    const response = await post("/api/submissions", {
      petitionId: crypto.randomUUID(),
      versionHash: toBase64Url(randomBytes(32)),
      ciphertext: toBase64Url(randomBytes(64)),
      ticket: {
        epochId: "e1",
        salt: toBase64Url(randomBytes(16)),
        randomizer: toBase64Url(randomBytes(32)),
        signature: toBase64Url(randomBytes(64)),
      },
      proof: {
        merkleTreeDepth: 20,
        merkleTreeRoot: scalar,
        nullifier: scalar,
        message: scalar,
        scope: scalar,
        points: [...Array.from({ length: 7 }, () => scalar), "1".repeat(101)],
      },
    });
    expect(((await response.json()) as { error: string }).error).toBe("request-invalid");
  });

  it("withdrawal responses are byte-identical whether or not the identity signed", async () => {
    const { buildWithdrawalProof } = await import("@petitions/test-helpers/proofs");
    const { artifacts, groupCommitments } = await import("@petitions/test-helpers/integration/actors");
    const { fromBase64Url, toBase64Url } = await import("@petitions/crypto");
    const stranger = await registerMember(harness);
    harness.clock.advanceMinutes(15);
    await runGroupBatch(harness.context);
    await harness.closeSlot(); // logged, so the members count toward the floor
    const bodies: string[] = [];
    for (const member of [alice, stranger]) {
      const { challenge } = (await (await post("/api/withdrawals/challenge", {})).json()) as { challenge: string };
      const proof = await buildWithdrawalProof(
        {
          identitySecret: member.identitySecret,
          commitments: await groupCommitments(harness),
          treeDepth: harness.context.config.treeDepth,
          artifacts,
        },
        petition.petitionId,
        petition.versionHash,
        fromBase64Url(challenge),
      );
      const response = await post("/api/withdrawals", {
        petitionId: petition.petitionId,
        challenge: toBase64Url(fromBase64Url(challenge)),
        proof,
      });
      expect(response.status).toBe(200);
      bodies.push(await response.text());
    }
    expect(bodies[0]).toBe(UNIFORM_BODIES.withdrawal);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("refuses foreign or missing Origin on writes and non-JSON bodies; DELETE needs no body", async () => {
    expect((await post("/api/submissions", {}, { origin: "https://evil.example" })).status).toBe(403);
    const noOrigin = await app.request("/api/submissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(noOrigin.status).toBe(403);
    const form = await app.request("/api/submissions", {
      method: "POST",
      headers: { origin: "https://peticoes.test", "content-type": "text/plain" },
      body: "x",
    });
    expect(form.status).toBe(400);
    expect((await post("/api/account/keyring", {})).status).toBe(401);
    // A body-less DELETE reaches the route (401 here: no session), not the content-type check.
    const deletion = await app.request("/api/account", {
      method: "DELETE",
      headers: { origin: "https://peticoes.test" },
    });
    expect(deletion.status).toBe(401);
    expect((await app.request("/api/account", { method: "DELETE" })).status).toBe(403);
  });

  it("reading pages need no JavaScript, stay under 25 kB, and carry a strict CSP", async () => {
    for (const lang of ["pt-PT", "en"]) {
      for (const path of ["/", "/teste-http", "/ajuda", "/termos", "/registos", "/ajuda/compromisso"]) {
        const response = await app.request(`${path}?lang=${lang}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
        expect(response.headers.get("vary")?.toLowerCase()).toContain("cookie");
        const html = await response.text();
        expect(html).toContain('<script src="/static/build/theme-test.js" integrity="sha384-test"></script>');
        // Reading remains server-rendered. These two small scripts only enhance clipboard/help return.
        if (path === "/teste-http" || path === "/ajuda") {
          expect(html).toMatch(
            new RegExp(`<script type="module" src="/static/build/${path === "/ajuda" ? "help" : "share"}-`),
          );
        } else expect(html).not.toContain('<script type="module"');
        expect(new TextEncoder().encode(html).length, `${path} ${lang}`).toBeLessThan(25_000);
        const text = html.replace(/<[^>]+>/g, " ");
        // No message key ever reaches the page in place of its words ("home.signatures").
        expect([path, lang, rawKeys(text)]).toEqual([path, lang, []]);
      }
    }
    // The counts are what the closed slots show, with their time.
    await harness.closeSlot();
    const petitionPage = await (await app.request("/teste-http")).text();
    expect(petitionPage).toContain("3 assinaturas recebidas");
    expect(petitionPage).toMatch(/Última atualização às \d\d:\d\d \(UTC\)/);
    expect(petitionPage).not.toContain("Pedidos de retirada:");
    expect(petitionPage).toContain("Este texto não pode mudar");
  });

  it("serves D with the publish evidence, and the public logs", async () => {
    const document = (await (await app.request("/teste-http/documento.json")).json()) as {
      versionHash: string;
      publishEvidence: { authorCiphertextHash: string };
    };
    expect(document.versionHash).toHaveLength(64);
    await harness.closeSlot();
    const log = (await (await app.request(`/api/petitions/${petition.petitionId}/submissions-log`)).json()) as {
      entries: { ciphertextHash: string }[];
    };
    expect(log.entries[0]!.ciphertextHash).toBe(document.publishEvidence.authorCiphertextHash);
    expect(log.entries).toHaveLength(3);
    const path = `/api/petitions/${petition.petitionId}/submissions-log`;
    const farPage = await app.request(`${path}?page=429497`);
    expect(farPage.status).toBe(200);
    expect(await farPage.json()).toMatchObject({ entries: [], next: null });
    expect((await app.request("/api/petitions/not-a-uuid/submissions-log")).status).toBe(400);
    const transparency = (await (await app.request("/api/transparency")).json()) as { entries: { kind: string }[] };
    expect(transparency.entries.map((entry) => entry.kind)).toContain("publish");
  });
});

describe("monitor", () => {
  it("reads every page of both logs; passes on an honest log and catches a rewritten entry", async () => {
    const { runChecks } = await import("@petitions/test-helpers/monitor");
    // Two entries per page, so every reader must follow `next`.
    const harness = await createHarness({ submission: { logPageSize: 2 } });
    try {
      const author = await registerMember(harness);
      const signers = [await registerMember(harness), await registerMember(harness)];
      await openLog(harness); // logged, so the members count toward the floor
      const published = await publish(harness, author, { slug: "monitorizada" });
      for (const [index, signer] of signers.entries())
        expect((await sign(harness, signer, published, { fullName: `Pessoa ${index}` })).ok).toBe(true);
      expect((await sign(harness, author, published, { fullName: "Autora" })).ok).toBe(true);
      const dependencies = await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: harness.context.storage,
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        clock: harness.clock,
      });
      const app = createApp(dependencies);
      const fetcher = ((url: string) => app.request(url)) as unknown as typeof fetch;
      // A full log page is kept for good; the last one takes publications as they are made, so it is never kept.
      const caching = async (page: number) =>
        (await app.request(`/api/transparency?page=${page}`)).headers.get("cache-control");
      expect(await caching(0)).toContain("immutable");
      expect(await caching(429497)).toBe("no-cache");
      const options = { site: "https://peticoes.test", fetcher, now: () => harness.clock.now() };
      await harness.closeSlot();
      const first = await runChecks(options, { transparencyHead: null, submissionHeads: {} });
      const failing = (findings: { check: string; ok: boolean }[]) =>
        findings
          .filter(
            (finding) => !finding.ok && !finding.check.startsWith("publish") && !finding.check.startsWith("bundle"),
          )
          .map((finding) => finding.check);
      expect(failing(first.findings)).toEqual([]);
      expect(first.findings.some((finding) => finding.check === "transparency chain" && finding.ok)).toBe(true);
      const submissions = first.findings.find((finding) => finding.check === `submissions ${published.petitionId}`);
      expect(submissions).toMatchObject({ ok: true, detail: "4 entries, chain valid" });
      const page = (await (
        await app.request(`/api/petitions/${published.petitionId}/submissions-log?page=0`)
      ).json()) as {
        entries: unknown[];
        next: number | null;
      };
      expect(page).toMatchObject({ next: 1 });
      expect(page.entries).toHaveLength(2);
      await harness.database
        .sql`update transparency_log set payload = replace(payload, '"day"', '"daz"') where seq = 1`;
      const second = await runChecks(options, first.state);
      expect(failing(second.findings)).toContain("transparency chain");
      // A failing run keeps nothing, so the next run still compares against the state kept before.
      const { stateToKeep } = await import("@petitions/monitor");
      expect(stateToKeep(second)).toBeUndefined();
      const kept = first.state;
      expect(failing((await runChecks(options, kept)).findings)).toContain("transparency chain");
      // A rollback to an older, internally consistent log is caught from the head history.
      const rolledBack = { ...kept, transparencyHistory: [{ seq: 9_999, entryHash: "00" }] };
      expect(failing((await runChecks(options, rolledBack)).findings)).toContain("transparency only grows");
      // Relabelled outside the chain: the outer kind no longer says what the chained payload says.
      await harness.database
        .sql`update transparency_log set payload = replace(payload, '"daz"', '"day"'), kind = 'moderation' where seq = 1`;
      expect(failing((await runChecks(options, kept)).findings)).toContain("transparency metadata 1");
    } finally {
      await harness.close();
    }
  });
});

describe("static files", () => {
  it("keeps only names that carry their content's hash for a year", () => {
    // An area catalog keeps its address when the build changes it.
    expect(staticCacheControl("/static/build/areas/pt-caop-2025.json")).toBe("public, max-age=3600");
    expect(staticCacheControl("/static/build/style.css")).toBe("public, max-age=3600");
    for (const path of [
      "/static/build/sign-JXZG2Q6Y.js",
      "/static/build/sign-JXZG2Q6Y.js.LEGAL.txt",
      `/static/build/theme-${"a".repeat(64)}.js`,
    ])
      expect(staticCacheControl(path)).toBe("public, max-age=31536000, immutable");
  });
});

describe("a copy the requester already has", () => {
  it("is named by its tag, weak or strong, alone, in a list or by *", () => {
    for (const header of ['"abc"', 'W/"abc"', '"x", W/"abc"', ' W/"y" ,"abc" ', "*"])
      expect(etagMatches(header, '"abc"')).toBe(true);
    for (const header of [undefined, "", '"abcd"', 'W/"ab"', "abc", '"x", "y"'])
      expect(etagMatches(header, '"abc"')).toBe(false);
  });
});
