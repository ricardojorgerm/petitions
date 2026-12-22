// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { createHmac, scryptSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portugal } from "@petitions/region-pt";
import { randomBytes, toBase64Url } from "@petitions/crypto";
import { FORM_WORK, meetsWork, parseWork, solveWork } from "@petitions/crypto/work";
import { currentEpoch, ensureTicketEpochs, today } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { prepareTicket } from "../../../apps/client/src/protocol/ticket.ts";
import { attachSplitPublication, buildDependencies, type ServerDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { workChallenge } from "../src/security/form-work.ts";
import { createRateLimiter, policies } from "../src/security/rate-limit.ts";

let h: TestHarness;
let deps: ServerDependencies;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  h = await createHarness({ rateLimits: { proofOfWorkBits: 2 } });
  await ensureTicketEpochs(h.context);
  const member = await registerMember(h);
  await publish(h, member, { slug: "obra-a" });
  await publish(h, member, { slug: "obra-b" });
  await h.context.storage.putProfile({
    accountId: member.accountId,
    handle: "autora-a",
    displayName: "Autora A",
    bio: "",
    website: "",
    contactRelay: false,
    contact: "perfil@example.test",
    memberSince: today(h.context),
  });
  deps = await buildDependencies({
    config: h.context.config,
    region: portugal,
    storage: h.context.storage,
    serverSecret: randomBytes(32),
    mailer: { send: async () => {} },
    clock: h.clock,
  });
  app = createApp({ ...deps, context: h.context });
});
afterAll(() => h?.close());

const challengeOn = async (page: string) =>
  (await (await app.request(page)).text()).match(/name="work" value="([^"]+)"/)?.[1] ?? "";
const post = (action: string, fields: Record<string, string>, origin = h.context.config.site.origin) =>
  app.request(action, {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: String(new URLSearchParams(fields)),
  });
const solved = async (work: string) => ({ work, counter: String(await solveWork(work)) });
/** A counter that does not solve `work`. */
const wrongCounter = (work: string) => {
  const { N, r, p, dkLen } = FORM_WORK;
  for (let counter = 0; ; counter++)
    if (!meetsWork(scryptSync(work, String(counter), dkLen, { N, r, p }), 2)) return String(counter);
};

describe.each([
  { page: "/obra-a/autor", action: "/obra-a/autor/contacto", other: "/obra-b/autor/contacto", contact: "autora@" },
  { page: "/u/autora-a", action: "/u/autora-a/contacto", other: "/u/autora-b/contacto", contact: "perfil@" },
])("the contact reveal from $page", ({ page, action, other, contact }) => {
  it("carries a fresh challenge on every visit, and its button waits for the script", async () => {
    const html = await (await app.request(page)).text();
    expect(html).toContain('<button type="submit" disabled>');
    expect(html).toContain('<noscript><p class="notice warn">Este botão precisa de JavaScript.</p></noscript>');
    const first = await challengeOn(page);
    expect(first).not.toBe("");
    expect(await challengeOn(page)).not.toBe(first);
  });

  it("shows the contact only for a solved challenge", async () => {
    const refused = await post(action, {});
    expect(refused.status).toBe(429);
    expect(await refused.text()).not.toContain(contact);
    const shown = await post(action, await solved(await challengeOn(page)));
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain(contact);
  });

  it("refuses a wrong counter, a tampered challenge, another form's challenge and an expired one", async () => {
    const work = await challengeOn(page);
    const at = work.length - 5; // inside the MAC: its last character carries padding bits
    const tampered = `${work.slice(0, at)}${work[at] === "A" ? "B" : "A"}${work.slice(at + 1)}`;
    const attempts = [
      { work, counter: wrongCounter(work) },
      await solved(tampered),
      await solved(await workChallenge({ context: h.context }, other)),
    ];
    const refused = async (fields: Record<string, string>) => {
      const response = await post(action, fields);
      return response.status === 429 && !(await response.text()).includes(contact);
    };
    for (const fields of attempts) expect(await refused(fields)).toBe(true);
    const answer = await solved(work);
    h.clock.advanceMinutes(6);
    expect(await refused(answer)).toBe(true);
  });

  it("answers a refused reveal with the page again: a notice and a fresh challenge that works", async () => {
    const stale = await solved(await challengeOn(page));
    h.clock.advanceMinutes(6);
    const refused = await post(action, stale);
    const html = await refused.text();
    expect(refused.status).toBe(429);
    expect(html).toContain("Algo correu mal. Tente outra vez.");
    expect(html).not.toContain(contact);
    const fresh = html.match(/name="work" value="([^"]+)"/)?.[1] ?? "";
    expect(fresh).not.toBe(stale.work);
    expect(await (await post(action, await solved(fresh))).text()).toContain(contact);
  });

  it("refuses a body that is not a form, without a server error", async () => {
    const response = await app.request(action, {
      method: "POST",
      headers: { origin: h.context.config.site.origin, "content-type": "multipart/form-data; boundary=x" },
      body: "not a form",
    });
    expect(response.status).toBe(429);
  });

  it("keeps a challenge good for its minutes of real time across a publication's tick", async () => {
    const split = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: { send: async () => {} },
      clock: h.clock,
    });
    split.actualClock = split.context.clock; // as the server does (start.ts)
    let cutoff = h.clock.now();
    attachSplitPublication(split, {
      publicStorage: h.context.storage,
      publicClock: { now: () => cutoff },
      publicSlotMinutes: () => 15,
      publicAnonymityFloor: () => undefined,
    } as never);
    const slotted = createApp(split);
    h.clock.advanceMinutes(14);
    const challenge = (await (await slotted.request(page)).text()).match(/name="work" value="([^"]+)"/)?.[1] ?? "";
    h.clock.advanceMinutes(2);
    cutoff = new Date(cutoff.getTime() + 15 * 60_000);
    const shown = await slotted.request(action, {
      method: "POST",
      headers: { origin: h.context.config.site.origin, "content-type": "application/x-www-form-urlencoded" },
      body: String(new URLSearchParams(await solved(challenge))),
    });
    expect(await shown.text()).toContain(contact);
  });
});

/** An API request from the site's own pages, with `work` (a challenge and its counter) in the `x-work` header. */
const api = (path: string, init: { method?: string; body?: unknown; work?: { work: string; counter: string } } = {}) =>
  app.request(path, {
    method: init.method ?? "POST",
    headers: {
      origin: h.context.config.site.origin,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.work ? { "x-work": `${init.work.work}.${init.work.counter}` } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const count = async (table: "email_queue" | "challenges") =>
  (await h.database.sql`select count(*)::int as n from ${h.database.sql(table)}`)[0]!.n as number;
/** A guest's signing-email request, as the signing page sends it. */
async function guestEmail() {
  const epoch = (await currentEpoch(h.context))!;
  const ticket = await prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: epoch.keys.guest.publicKeySpki! });
  return {
    epochId: epoch.epochId,
    blinded: toBase64Url(ticket.blinded),
    email: `guest-${crypto.randomUUID().slice(0, 8)}@example.org`,
    morePrivate: false,
    pendingId: toBase64Url(randomBytes(16)),
  };
}

describe("the API's proof of work", () => {
  const PROTECTED = [
    ...[
      "tickets/email",
      "tickets/guest-email",
      "tickets/allowance",
      "admissions",
      "admissions/upgrade",
      "migrations",
      "submissions",
      "submissions/guest",
      "withdrawals/email",
      "withdrawals/guest-email",
      "withdrawals/guest",
      "withdrawals",
      "reports",
      "author/petitions",
      "author/petitions/some-id/updates",
    ].map((path) => ({ method: "POST", path: `/api/${path}` })),
    { method: "POST", path: "/api/withdrawals/challenge" },
    { method: "POST", path: "/api/reports/challenge" },
  ];

  it("refuses every protected request without a solution, with a fresh challenge, and does nothing", async () => {
    const [emails, challenges] = [await count("email_queue"), await count("challenges")];
    for (const { method, path } of PROTECTED) {
      const response = await api(path, { method, ...(method === "POST" ? { body: await guestEmail() } : {}) });
      const body = (await response.json()) as { error: string; challenge: string };
      expect([path, response.status, body.error]).toEqual([path, 429, "work-needed"]);
      expect(body.challenge).toMatch(/^\d+\.2\.[\w-]+\.[\w-]+$/);
    }
    expect([await count("email_queue"), await count("challenges")]).toEqual([emails, challenges]);
    // Other requests are not asked for one: an author's goal change, a slug check.
    expect((await api("/api/author/petitions/some-id/goals", { body: {} })).status).toBe(401);
    expect((await api("/api/slugs/check", { body: {} })).status).not.toBe(429);
  });

  it("issues a challenge only on a POST from the site: a GET, a HEAD or another site's POST stores nothing", async () => {
    const challenges = await count("challenges");
    for (const path of ["/api/withdrawals/challenge", "/api/reports/challenge"]) {
      const work = await solved(await workChallenge({ context: h.context }, path));
      for (const method of ["GET", "HEAD"]) expect((await api(path, { method, work })).status).toBe(404);
      const foreign = await app.request(path, {
        method: "POST",
        headers: { origin: "https://elsewhere.test", "x-work": `${work.work}.${work.counter}` },
      });
      expect(foreign.status).toBe(403);
    }
    expect(await count("challenges")).toBe(challenges);
  });

  it("lets a request with a fresh solution through, as before", async () => {
    const emails = await count("email_queue");
    const path = "/api/tickets/guest-email";
    expect(
      (
        await api(path, {
          body: await guestEmail(),
          work: await solved(await workChallenge({ context: h.context }, path)),
        })
      ).status,
    ).toBe(200);
    expect(await count("email_queue")).toBe(emails + 1);
    const challenges = await count("challenges");
    const issuer = "/api/withdrawals/challenge";
    const answer = await api(issuer, {
      work: await solved(await workChallenge({ context: h.context }, issuer)),
    });
    expect(answer.status).toBe(200);
    expect(await count("challenges")).toBe(challenges + 1);
  });

  it("refuses a reused, tampered, expired or another route's solution", async () => {
    const issuer = "/api/withdrawals/challenge";
    const asked = async (work: { work: string; counter: string }) => {
      const response = await api(issuer, { work });
      return response.status === 429 && ((await response.json()) as { error: string }).error === "work-needed";
    };
    const once = await solved(await workChallenge({ context: h.context }, issuer));
    expect(await asked(once)).toBe(false);
    expect(await asked(once)).toBe(true);
    const fresh = await workChallenge({ context: h.context }, issuer);
    const at = fresh.length - 5;
    expect(
      await asked(await solved(`${fresh.slice(0, at)}${fresh[at] === "A" ? "B" : "A"}${fresh.slice(at + 1)}`)),
    ).toBe(true);
    expect(await asked(await solved(await workChallenge({ context: h.context }, "/api/reports/challenge")))).toBe(true);
    const late = await solved(await workChallenge({ context: h.context }, issuer));
    h.clock.advanceMinutes(6);
    expect(await asked(late)).toBe(true);
  });

  it("lets a challenge answered with wrong counters still be solved, and spends it only then", async () => {
    const issuer = "/api/withdrawals/challenge";
    const work = await workChallenge({ context: h.context }, issuer);
    for (let attempt = 0; attempt < 3; attempt++)
      expect((await api(issuer, { work: { work, counter: wrongCounter(work) } })).status).toBe(429);
    const answer = await solved(work);
    expect((await api(issuer, { work: answer })).status).toBe(200);
    expect((await api(issuer, { work: answer })).status).toBe(429);
  });

  it("refuses a solution of a challenge in another spelling than the one the server wrote", async () => {
    const issuer = "/api/withdrawals/challenge";
    const challenges = await count("challenges");
    for (const spell of [(work: string) => `${work}.x`, (work: string) => `${work}=`, (work: string) => `${work}!`]) {
      const work = spell(await workChallenge({ context: h.context }, issuer));
      const { N, r, p, dkLen } = FORM_WORK;
      let counter = 0;
      while (!meetsWork(scryptSync(work, String(counter), dkLen, { N, r, p }), 2)) counter++;
      expect((await api(issuer, { work: { work, counter: String(counter) } })).status).toBe(429);
    }
    expect(await count("challenges")).toBe(challenges);
  });

  it("asks nothing when the setting is 0", async () => {
    const off = await createHarness();
    try {
      const plain = createApp(
        await buildDependencies({
          config: off.context.config,
          region: portugal,
          storage: off.context.storage,
          serverSecret: randomBytes(32),
          mailer: { send: async () => {} },
          clock: off.clock,
        }),
      );
      const response = await plain.request("/api/withdrawals/challenge", {
        method: "POST",
        headers: { origin: off.context.config.site.origin },
      });
      expect(response.status).toBe(200);
    } finally {
      await off.close();
    }
  });
});

describe("the contact reveal's daily ladder", () => {
  it("asks harder work past the distinct-author step, refuses old bits, and stops at the hard cap", async () => {
    const own = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: { send: async () => {} },
      clock: h.clock,
    });
    // Small thresholds exercise the exact same ladder without 31 scrypt solves (rate-ladder.test.ts checks 5/30 math).
    const base = policies(30);
    const rateLimiter = createRateLimiter(
      (policy, day) => createHmac("sha256", "k").update(`${policy}|${day}`).digest(),
      { ...base, contact: { ...base.contact, distinct: 1, distinctHard: 2 } },
      () => h.clock.now().getTime(),
    );
    const ladder = createApp({ ...own, context: h.context, rateLimiter });
    const handles: string[] = [];
    for (let index = 1; index <= 3; index++) {
      const member = await registerMember(h);
      const handle = `escada-${index}`;
      await h.context.storage.putProfile({
        accountId: member.accountId,
        handle,
        displayName: `Autor ${index}`,
        bio: "",
        website: "",
        contactRelay: false,
        contact: `autor${index}@example.test`,
        memberSince: today(h.context),
      });
      handles.push(handle);
    }
    const challengeOf = async (handle: string) =>
      (await (await ladder.request(`/u/${handle}`)).text()).match(/name="work" value="([^"]+)"/)?.[1] ?? "";
    const bitsOf = (challenge: string) => parseWork(challenge)!.bits;
    const reveal = async (handle: string, work?: string) => {
      h.clock.advanceMinutes(2);
      return ladder.request(`/u/${handle}/contacto`, {
        method: "POST",
        headers: { origin: h.context.config.site.origin, "content-type": "application/x-www-form-urlencoded" },
        body: String(new URLSearchParams(await solved(work ?? (await challengeOf(handle))))),
      });
    };

    expect(bitsOf(await challengeOf(handles[0]!))).toBe(2);
    expect(await (await reveal(handles[0]!)).text()).toContain("autor1@example.test");
    // The same author again is no new author: still the site's own bits, and the next author's are one more.
    expect(bitsOf(await challengeOf(handles[0]!))).toBe(2);
    expect(await (await reveal(handles[0]!)).text()).toContain("autor1@");
    expect(bitsOf(await challengeOf(handles[1]!))).toBe(3);

    // A challenge fetched at the old bits (before climbing) is refused, and the page asks the harder one.
    const stale = await reveal(handles[1]!, await workChallenge({ context: h.context }, `/u/${handles[1]}/contacto`));
    const page = await stale.text();
    expect(stale.status).toBe(429);
    expect(page).not.toContain("autor2@");
    expect(bitsOf(page.match(/name="work" value="([^"]+)"/)![1]!)).toBe(3);
    expect(await (await reveal(handles[1]!)).text()).toContain("autor2@");

    const refused = await reveal(handles[2]!);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const text = await refused.text();
    expect(text).toContain("Este endereço chegou ao limite de hoje. Tente outra vez amanhã.");
    expect(text).not.toContain("autor3@");
  });
});
