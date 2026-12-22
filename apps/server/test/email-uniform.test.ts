// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScratchBusy, ScratchFenced } from "@petitions/adapter-postgres";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { currentEpoch, ensureTicketEpochs, expiryAfter, SITE_WIDE, today } from "@petitions/core";
import { blindTicket, deriveAdmissionToken, importTicketPublicKey, randomBytes, toBase64Url } from "@petitions/crypto";
import { identityCommitment } from "@petitions/crypto/semaphore-identity";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { prepareTicket } from "../../../apps/client/src/protocol/ticket.ts";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { inTurns } from "@petitions/core/turns";
import { UNIFORM_BODIES } from "../src/uniform.ts";

const FLOOR = 200;
/** A proof of the right shape; no route here gets as far as checking it. */
const PROOF = {
  merkleTreeDepth: 16,
  merkleTreeRoot: "1",
  nullifier: "2",
  message: "3",
  scope: "4",
  points: Array(8).fill("5"),
};

describe("the email requests answer in uniform time", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;

  beforeAll(async () => {
    harness = await createHarness({
      submission: { responseFloorMilliseconds: FLOOR },
      rateLimits: {
        emailAdmissionsPerAddressPerWeek: 1,
        emailsPerAddressPerWeek: 2,
        guestTicketsPerAddressPerWeek: 1,
        requestsPerIpPerMinute: 600,
      },
    });
    await ensureTicketEpochs(harness.context);
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp({ ...dependencies, context: harness.context });
  });
  afterAll(() => harness.close());

  /** One email-route request with an admission, as the signing page sends it. */
  async function emailRequest(email: string) {
    const epoch = (await currentEpoch(harness.context))!;
    const token = await deriveAdmissionToken({
      epochId: epoch.epochId,
      commitment: identityCommitment(randomBytes(32)),
      salt: randomBytes(32),
    });
    const admission = await blindTicket(await importTicketPublicKey(epoch.keys.admission.publicKeySpki), token);
    const ticket = await prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: epoch.keys.ticket.publicKeySpki });
    return {
      epochId: epoch.epochId,
      blinded: toBase64Url(ticket.blinded),
      email,
      morePrivate: false,
      pendingId: toBase64Url(randomBytes(16)),
      admissionBlinded: toBase64Url(admission.blinded),
    };
  }

  const guestWithdrawalRequest = (email: string) => guestRequest(email, "withdrawal");

  /** A guest's email request, as the signing or the withdrawal page sends it. */
  async function guestRequest(email: string, purpose: "guest" | "withdrawal") {
    const epoch = (await currentEpoch(harness.context))!;
    const key = purpose === "guest" ? epoch.keys.guest.publicKeySpki : epoch.keys["guest-withdrawal"].publicKeySpki;
    const ticket = await prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: key! });
    return {
      epochId: epoch.epochId,
      blinded: toBase64Url(ticket.blinded),
      email,
      morePrivate: false,
      pendingId: toBase64Url(randomBytes(16)),
    };
  }

  async function send(path: string, body: unknown, to = app) {
    const started = performance.now();
    const response = await to.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://peticoes.test" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.text(),
      headers: [...response.headers.entries()]
        .filter(([name]) => name !== "date")
        .map(([name, value]) => `${name}:${value}`)
        .sort()
        .join("\n"),
      milliseconds: performance.now() - started,
    };
  }

  it("accepted, quota spent and retried look the same: body, headers and the floor", async () => {
    const first = await emailRequest("ana@example.org");
    const answers = [
      await send("/api/tickets/email", first),
      // The mailbox's one admission this week is taken: the same answer, and no email goes.
      await send("/api/tickets/email", await emailRequest("ana@example.org")),
      await send("/api/tickets/email", first),
      await send("/api/withdrawals/email", { email: "ana@example.org", pendingId: "w".repeat(22), morePrivate: false }),
      await send("/api/withdrawals/guest-email", await guestWithdrawalRequest("ana@example.org")),
      await send("/api/tickets/guest-email", await guestRequest("ana@example.org", "guest")),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(answer.body).toBe(UNIFORM_BODIES.email);
      expect(answer.headers).toBe(answers[0]!.headers);
      expect(answer.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
    }
    // A request that is not valid is refused, after the same wait.
    const invalid = await send("/api/tickets/email", { email: "x" });
    expect(invalid.status).toBe(400);
    expect(invalid.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
  });
  it("refuses an admission value the key cannot sign alike, whether or not the mailbox's admissions are used", async () => {
    const outOfRange = toBase64Url(new Uint8Array(256).fill(0xff));
    for (const path of ["/api/tickets/email", "/api/withdrawals/email"]) {
      const used = `${path.includes("tickets") ? "sign" : "withdraw"}-admitted@example.org`;
      const fresh = `${path.includes("tickets") ? "sign" : "withdraw"}-new@example.org`;
      expect((await send("/api/tickets/email", await emailRequest(used))).status).toBe(200);
      const answers = [];
      for (const email of [used, fresh]) {
        const { blinded, ...request } = { ...(await emailRequest(email)), admissionBlinded: outOfRange };
        const answer = await send(path, path.includes("tickets") ? { ...request, blinded } : request);
        answers.push([answer.status, answer.body]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]![0]).toBe(400);
    }
  });
  it("hides the ordinary send quota on both email routes, including cross-route use and retry", async () => {
    for (const path of ["/api/tickets/email", "/api/withdrawals/email"]) {
      const email = path.includes("tickets") ? "send-cap@example.org" : "withdraw-cap@example.org";
      const { admissionBlinded: _, ...first } = await emailRequest(email);
      const accepted = await send("/api/tickets/email", first);
      const second = { email, pendingId: toBase64Url(randomBytes(16)), morePrivate: false };
      const otherRoute = await send("/api/withdrawals/email", second);
      const before = (await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n;
      const { admissionBlinded: __, ...ordinary } = await emailRequest(email);
      const spent = path.includes("tickets") ? ordinary : { ...second, pendingId: toBase64Url(randomBytes(16)) };
      const answers = [
        accepted,
        otherRoute,
        await send(path, spent),
        await send(path, spent),
        await send("/api/tickets/email", first),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(200);
        expect(answer.body).toBe(UNIFORM_BODIES.email);
        expect(answer.headers).toBe(accepted.headers);
        expect(answer.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
      }
      expect((await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n).toBe(before);
    }
  });
  it("answers an exact retry as it was first answered, whichever quota the first request met", async () => {
    const path = "/api/tickets/guest-email";
    const withdrawal = (email: string) =>
      send("/api/withdrawals/email", { email, pendingId: toBase64Url(randomBytes(16)), morePrivate: false });
    // One mailbox past the send quota of two, one past the guest quota of one, one past neither.
    await withdrawal("send-spent@example.org");
    await withdrawal("send-spent@example.org");
    await send(path, await guestRequest("guest-spent@example.org", "guest"));
    // A later slot, part of the way in: what is remembered from here on expires apart from the rows above.
    harness.clock.advanceMinutes(22);
    const before = (await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n;
    const requests = await Promise.all(
      ["queued@example.org", "send-spent@example.org", "guest-spent@example.org"].map((email) =>
        guestRequest(email, "guest"),
      ),
    );
    const answers = [];
    for (const request of requests) answers.push(await send(path, request));
    expect((await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n).toBe(before + 1);
    // Each is remembered alike, until the same tick of the public clock.
    const expiresAt = expiryAfter(harness.context, harness.context.config.windows.issuanceCacheMinutes);
    expect(
      await harness.database.sql`select 1 from ticket_issuance_cache where expires_at = ${expiresAt}`,
    ).toHaveLength(requests.length);
    // Guest signing is switched off: a new request is refused, a retry is not.
    const { revision } = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({ values: { guestSignatures: false }, revision: revision + 1 });
    expect((await send(path, await guestRequest("queued@example.org", "guest"))).status).toBe(403);
    for (const request of requests) answers.push(await send(path, request));
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(answer.body).toBe(UNIFORM_BODIES.email);
      expect(answer.headers).toBe(answers[0]!.headers);
    }
  });
  it("waits for the floor when the service fails, whether the store is busy, deposed or broken", async () => {
    const guest = await guestWithdrawalRequest("fails@example.org");
    for (const [failure, status, error] of [
      [new ScratchBusy("drain"), 503, "busy"],
      [new ScratchFenced("deposed"), 503, "busy"],
      [new Error("broken"), 500, "server-error"],
    ] as const) {
      // Every read and write of the store fails: no route gets as far as an answer of its own.
      const storage = new Proxy(harness.context.storage, {
        get: () => () => Promise.reject(failure),
      });
      const failing = createApp({ ...dependencies, context: { ...harness.context, storage } });
      for (const path of ["/api/withdrawals/guest-email", "/api/withdrawals"]) {
        const answer = await send(
          path,
          path.endsWith("email") ? guest : { petitionId: crypto.randomUUID(), challenge: "AAAA", proof: PROOF },
          failing,
        );
        expect([path, answer.status, JSON.parse(answer.body).error]).toEqual([path, status, error]);
        expect(answer.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
      }
    }
  });
  it("answers busy past what the server takes at a time, padded like any answer, and finishes what it took", async () => {
    // One write at a time and one waiting, where a server takes as many as main has connections.
    const bounded = createApp({ ...dependencies, context: harness.context, writeTurn: inTurns(1, 1) });
    const queued = async () => (await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n;
    const path = "/api/withdrawals/email";
    const requests = ["a", "b", "c", "d"].map((name) => ({
      email: `turn-${name}@example.org`,
      pendingId: toBase64Url(randomBytes(16)),
      morePrivate: false,
    }));
    const before = await queued();
    const answers = await Promise.all(requests.map((request) => send(path, request, bounded)));
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 503, 503]);
    for (const answer of answers) expect(answer.milliseconds).toBeGreaterThanOrEqual(FLOOR - 5);
    const [, , busy, alsoBusy] = answers;
    expect(JSON.parse(busy!.body).error).toBe("busy");
    expect([alsoBusy!.body, alsoBusy!.headers]).toEqual([busy!.body, busy!.headers]);
    expect(await queued()).toBe(before + 2);
    // Sent again once there is room, a refused request is taken.
    expect((await send(path, requests[3], bounded)).status).toBe(200);
    expect(await queued()).toBe(before + 3);

    // A write that answers in the open is refused the same way, while the work taken is still running.
    const writeTurn = inTurns(1, 0);
    const open = createApp({ ...dependencies, context: harness.context, writeTurn });
    let end!: () => void;
    const taken = writeTurn(() => new Promise<void>((resolve) => (end = resolve)));
    const admission = {
      commitment: "1",
      ticket: { epochId: "1", salt: "AAAA", randomizer: "AAAA", signature: "AAAA" },
    };
    const refused = await send("/api/admissions", admission, open);
    expect([refused.status, JSON.parse(refused.body).error]).toEqual([503, "busy"]);
    end();
    await taken;
    expect((await send("/api/admissions", admission, open)).status).not.toBe(503);
  });
  it("tells the operator once a day when a site-wide email cap refuses, with the cap and its setting only", async () => {
    const { config } = harness.context;
    const lines: string[] = [];
    // No signing email may go, so each one asked for is refused.
    const signingEmailsPerDay = 0;
    const capped = createApp({
      ...dependencies,
      context: { ...harness.context, config: { ...config, rateLimits: { ...config.rateLimits, signingEmailsPerDay } } },
      alert: (line) => lines.push(line),
    });
    const refused = async () =>
      (await send("/api/tickets/email", await emailRequest("cap-reached@example.org"), capped)).status;
    expect(await refused()).toBe(503);
    expect(lines).toEqual(["budget-full budget=signing-email cap=0 setting=rateLimits.signingEmailsPerDay"]);
    // A later refusal that day writes nothing; nor does the line name the request.
    expect(await refused()).toBe(503);
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toMatch(/example|cap-reached|@/);
    // The next day's first refusal is told again.
    harness.clock.advanceDays(1);
    await ensureTicketEpochs(harness.context);
    expect(await refused()).toBe(503);
    expect(lines).toHaveLength(2);
  });
  it("tells the operator once a day when an email domain's share is used up, without naming the domain", async () => {
    const { storage } = harness.context;
    const { revision } = await storage.getSiteLimits();
    // No domain has a share left, and the site's own budgets have room.
    await storage.setSiteLimits({ values: { admissionsPerDomainPerDay: 0 }, revision: revision + 1 });
    try {
      const lines: string[] = [];
      const full = createApp({ ...dependencies, context: harness.context, alert: (line) => lines.push(line) });
      for (const address of ["first@share-used.example", "second@share-used.example"])
        expect((await send("/api/tickets/email", await emailRequest(address), full)).status).toBe(503);
      expect(lines).toEqual(["budget-full budget=admission-domain cap=0 setting=admissionsPerDomainPerDay"]);
    } finally {
      await storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  });
  it("tells the operator once a day when the day's group places are taken and someone is refused one", async () => {
    const { storage, secretBox, clock } = harness.context;
    const { revision } = await storage.getSiteLimits();
    // The day's places are held at what is taken now, so the next person to ask for one is refused.
    const taken = await storage.budgetSpent("admission", SITE_WIDE, today(harness.context));
    await storage.setSiteLimits({ values: { admissionsPerDay: taken }, revision: revision + 1 });
    try {
      const capsule = { id: "capsule", bucket: "guest@example.org", until: clock.now().getTime() + 3_600_000 };
      const sealed = await secretBox.seal(new TextEncoder().encode(JSON.stringify(capsule)), "mailbox-capsule");
      // Refused at the email step, and when joining right after a guest signature: each tells the operator.
      for (const ask of [
        async () => ["/api/tickets/email", await emailRequest("no-place@example.org")] as const,
        async () => {
          const { epochId, admissionBlinded } = await emailRequest("guest@example.org");
          return ["/api/admissions/upgrade", { capsule: toBase64Url(sealed), epochId, admissionBlinded }] as const;
        },
      ]) {
        const lines: string[] = [];
        const full = createApp({ ...dependencies, context: harness.context, alert: (line) => lines.push(line) });
        for (let attempt = 0; attempt < 2; attempt++) {
          const [path, body] = await ask();
          expect((await send(path, body, full)).status).toBe(503);
        }
        // Once, however many are refused; nothing of the request.
        expect(lines).toEqual([`budget-full budget=admission cap=${taken} setting=admissionsPerDay`]);
      }
    } finally {
      await storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  });
});
