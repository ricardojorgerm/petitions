// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createRateLimiter, policies, rateSubject, type RateVerdict } from "../src/security/rate-limit.ts";
import { workBits } from "../src/security/form-work.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A verdict as one value: the ladder's steps, or why it refused. */
const outcome = (verdict: RateVerdict) => (verdict.ok ? verdict.value : verdict.error);

/** The site's limiter at the default rate, on a clock the test moves, with the alert lines it writes. */
function siteLimiter(start = "2026-10-25T00:30:00Z") {
  let time = Date.parse(start);
  const alerts: string[] = [];
  const limiter = createRateLimiter(
    (policy, day) => createHmac("sha256", "k").update(`${policy}|${day}`).digest(),
    policies(30),
    () => time,
    (line) => alerts.push(line),
  );
  return { limiter, alerts, wait: (milliseconds: number) => (time += milliseconds) };
}

/** A contact reveal as the route makes it: the verdict, then the count once the work passed. */
function reveal(limiter: ReturnType<typeof siteLimiter>["limiter"], subject: string, author: string) {
  const verdict = limiter.allow("contact", rateSubject(subject), { target: author });
  if (verdict.ok) limiter.allow("contact", rateSubject(subject), { target: author, mode: "done" });
  return outcome(verdict);
}

describe("the rate ladder", () => {
  it("counts a hard daily limit even when the policy has no soft threshold", () => {
    const { limiter, wait } = siteLimiter();
    const subject = rateSubject("192.0.2.1");
    for (let part = 0; part < 200; part++) {
      if (part % 50 === 0) wait(MINUTE);
      expect(outcome(limiter.allow("upload", subject))).toBe(0);
    }
    expect(outcome(limiter.allow("upload", subject))).toBe("daily-limit");
    wait(DAY);
    expect(outcome(limiter.allow("upload", subject))).toBe(0);
  });

  it("lets a slow reveal every 20 minutes through the minute's burst, but climbs past 5 authors and stops past 30", () => {
    const { limiter, wait } = siteLimiter();
    const verdicts = [];
    for (let author = 1; author <= 31; author++) {
      wait(20 * MINUTE);
      verdicts.push(reveal(limiter, "192.0.2.1", `/u/autor-${author}/contacto`));
    }
    expect(verdicts.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(verdicts[5]).toBe(1);
    expect(verdicts.slice(5, 30).every((verdict) => typeof verdict === "number" && verdict >= 1)).toBe(true);
    expect(verdicts[30]).toBe("daily-limit");
    expect(verdicts).not.toContain("rate-limited");
  });

  it("does not climb for the same author again, and starts again the next day; another address is unaffected", () => {
    const { limiter, wait } = siteLimiter();
    for (let author = 1; author <= 5; author++) reveal(limiter, "192.0.2.1", `/autor-${author}`);
    for (let again = 0; again < 10; again++) {
      wait(MINUTE);
      expect(reveal(limiter, "192.0.2.1", "/autor-1")).toBe(0);
    }
    expect(outcome(limiter.allow("contact", rateSubject("192.0.2.1"), { target: "/autor-6", mode: "peek" }))).toBe(1);
    expect(outcome(limiter.allow("contact", rateSubject("192.0.2.2"), { target: "/autor-6", mode: "peek" }))).toBe(0);
    wait(DAY);
    expect(outcome(limiter.allow("contact", rateSubject("192.0.2.1"), { target: "/autor-6", mode: "peek" }))).toBe(0);
  });

  it("only raises the anonymous writes' proof of work, never refusing, up to the ladder's cap", () => {
    const { limiter, wait } = siteLimiter();
    const bits = [];
    for (let request = 0; request < 400; request++) {
      wait(30_000);
      const verdict = limiter.allow("submit", rateSubject("192.0.2.1"));
      expect(verdict.ok).toBe(true);
      limiter.allow("submit", rateSubject("192.0.2.1"), { mode: "done" });
      bits.push(workBits({ context: { config: { rateLimits: { proofOfWorkBits: 2 } } } } as never, verdict));
    }
    expect(bits.slice(0, 20)).toEqual(Array(20).fill(2));
    expect(Math.max(...bits)).toBe(4);
  });

  it("refuses a slow sweep of petitions for the day without tripping the minute's burst", () => {
    const { limiter, wait } = siteLimiter();
    const verdicts = [];
    for (let slug = 0; slug < 2_100; slug++) {
      wait(30_000);
      verdicts.push(outcome(limiter.allow("petition", rateSubject("192.0.2.1"), { target: `peticao-${slug}` })));
    }
    expect(verdicts).not.toContain("rate-limited");
    expect(verdicts.indexOf("daily-limit")).toBeGreaterThan(1_900);
  });

  it("never refuses a long day of ordinary browsing from one address", () => {
    const { limiter, wait } = siteLimiter();
    const refusals: string[] = [];
    for (let view = 0; view < 600; view++) {
      wait(20_000);
      const search = `?q=${view % 50}`;
      const [path, family] = (
        [
          [`/peticao-${view % 40}`, { policy: "petition", target: `peticao-${view % 40}` }],
          [`/u/autor-${view % 10}`, { policy: "profile", target: `autor-${view % 10}` }],
          [`/${search}`, { policy: "explore", target: search }],
          ["/ajuda", { policy: "petition", target: "ajuda" }],
        ] as const
      )[view % 4]!;
      for (const { policy, target } of [{ policy: "page" as const, target: path }, family]) {
        const verdict = limiter.allow(policy, rateSubject("192.0.2.1"), { target });
        if (!verdict.ok) refusals.push(verdict.error);
      }
      limiter.allow("read", rateSubject("192.0.2.1"), { target: `/api/transparency?page=${view}` });
    }
    expect(refusals).toEqual([]);
  });

  it("keeps a contact cap when a busy day's page views fill the visitor table, even views from the same /48", () => {
    const { limiter, wait } = siteLimiter();
    const address = (network: number) => `2001:db8:1:${network.toString(16)}::1`;
    for (let author = 1; author <= 30; author++) {
      wait(20 * MINUTE);
      reveal(limiter, address(0), `/autor-${author}`);
    }
    for (let network = 1; network <= 25_000; network++) {
      if (network % 1_000 === 0) wait(MINUTE);
      limiter.allow("page", rateSubject(address(network)), { target: "/" });
    }
    expect(reveal(limiter, address(0), "/autor-31")).toBe("daily-limit");
  });

  it("does not refuse a /48 past the distinct targets a count can measure while it is under its limit", () => {
    const { limiter, wait } = siteLimiter();
    const verdicts = new Set<number | string>();
    for (let read = 0; read < 50_000; read++) {
      if (read % 900 === 0) wait(MINUTE);
      const client = rateSubject(`2001:db8:2:${(read % 10).toString(16)}::1`);
      verdicts.add(outcome(limiter.allow("read", client, { target: `/api/petitions/${read}` })));
    }
    expect([...verdicts].filter((verdict) => typeof verdict === "string")).toEqual([]);
  });

  it("writes one surge line for a day far over the usual ones, and none for a quiet day", () => {
    const { limiter, alerts, wait } = siteLimiter();
    const day = (views: number) => {
      wait(DAY);
      for (let view = 0; view < views; view++)
        limiter.allow("page", rateSubject(`10.0.${view >> 8}.${view & 255}`), { target: "/" });
    };
    for (let quiet = 0; quiet < 4; quiet++) day(60);
    expect(alerts).toEqual([]);
    day(400);
    expect(alerts).toEqual(["surge policy=page total=301 median=60 multiple=5"]);
    day(70);
    expect(alerts).toHaveLength(1);
  });
});
