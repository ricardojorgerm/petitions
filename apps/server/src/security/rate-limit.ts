// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Every in-memory limit on one client: one table (`policies`), one limiter, never persisted. A client's key is
 * HMAC(k_policy_day, ip): nothing joins two policies or two days (no visitor is linked across days; slow work
 * over days shows only in the site's `surge` totals), the IP is never stored, and each replica counts its own.
 */
import { isIP } from "node:net";
import { createHmac } from "node:crypto";
import { err, ok, type Result } from "@petitions/core";
import { DAY, HOUR, MINUTE } from "@petitions/core/constants";
import { toDayString } from "@petitions/core/dates";
import { MAX_SHARED_LIST_BYTES, partCount } from "@petitions/core/shared-lists";

type Ladder = { hourly?: number; daily?: number; hard?: number; distinct?: number; distinctHard?: number };
/**
 * A burst (`limit` per window, refused past it), then the ladder: soft thresholds per hour and day and on targets
 * per day, one step per doubling; hard ones per day, refused until tomorrow. A `work` policy's ladder counts only
 * successes, so an attempt refused, unsolved or showing nothing never makes the next challenge dearer.
 */
type RateLimitRule = Ladder & { limit: number; windowMilliseconds: number; work?: boolean };
/**
 * A limiter's verdict: the ladder's steps (0: nothing more), or why it refuses: past the burst (`rate-limited`, for
 * the minute) or past a hard daily limit (`daily-limit`, until midnight UTC).
 */
export type RateVerdict = Result<number, "rate-limited" | "daily-limit">;
/** "peek" counts nothing; "done" counts a success. */
export type RateOptions = { target?: string; mode?: "peek" | "done" };
/** Who a limit counts: the key its counters use, and for an IPv6 client the /48 that it also counts under. */
export type RateSubject = { key: string; network?: string };
export type RateLimiter<Endpoint extends string = string> = {
  allow(policy: Endpoint, subject: RateSubject, options?: RateOptions): RateVerdict;
};

/**
 * Every policy at the per-address rate `r`: a burst a minute, then a ladder at the default rate (30), grown with a
 * higher one. Writes have the lowest ladder (20 an hour, 60 a day); reads and pages are caught by distinct targets.
 */
export function policies(r: number) {
  const row = (limit: number, ladder: Ladder = {}, work = false): RateLimitRule => ({
    limit,
    windowMilliseconds: MINUTE,
    work,
    ...Object.fromEntries(Object.entries(ladder).map(([name, value]) => [name, value * Math.max(1, r / 30)])),
  });
  const writes = { hourly: 20, daily: 60 };
  const upload = row(60, { hard: 200 });
  return {
    submit: row(Math.max(5, Math.floor(r / 3)), writes, true),
    "ticket-email": row(Math.max(5, Math.floor(r / 6)), writes, true),
    admission: row(10, writes, true),
    allowance: row(10, writes, true),
    report: row(10, { hourly: 10, daily: 30 }, true),
    withdraw: row(10, { hourly: 10, daily: 30 }, true),
    contact: row(20, { distinct: 5, distinctHard: 30 }, true),
    work: row(r),
    auth: row(r * 2),
    "session-write": row(r),
    "session-write-account": row(r),
    // A shared list's parts: about sixteen of the largest lists a day.
    upload,
    "upload-account": upload,
    // One download press can fetch four full passes of the largest file, including retries.
    "download-token": { limit: Infinity, windowMilliseconds: MINUTE, hard: 4 * partCount(MAX_SHARED_LIST_BYTES) },
    read: row(r * 4, { distinct: 2_000, distinctHard: 25_000 }),
    page: row(r * 10, { daily: 1_000, hard: 20_000, distinct: 300, distinctHard: 5_000 }),
    // Page families (a page's row in route-policy.ts), within the pages' burst.
    petition: row(Infinity, { distinct: 50, distinctHard: 2_000 }),
    profile: row(Infinity, { distinct: 20, distinctHard: 500 }),
    explore: row(Infinity, { distinct: 100, distinctHard: 3_000 }),
    image: row(r * 4, { distinct: 100, distinctHard: 2_000 }),
  };
}
export type RateLimitEndpoint = keyof ReturnType<typeof policies>;

/**
 * A rule for every policy, so a misspelt one fails to compile instead of counting under some other limit. Rules
 * may be a function, read on every request: the per-address rate is an administrator control.
 */
type Rules<Endpoint extends string> = Readonly<Record<Endpoint, RateLimitRule>>;

export function createRateLimiter<Endpoint extends string>(
  deriveEndpointDayKey: (endpoint: string, day: string) => Uint8Array,
  rulesSource: Rules<Endpoint> | (() => Rules<Endpoint>),
  now: () => number = Date.now,
  alert: (line: string) => void = () => {},
): RateLimiter<Endpoint> & { size(): number } {
  const currentRules = typeof rulesSource === "function" ? rulesSource : () => rulesSource;
  const counters = new Map<string, { count: number; until: number }>();
  /**
   * Different targets per client and day, by a 32-bit keyed hash: exact while the hard limit is small (contact),
   * else a fixed-size linear-counting sketch (k of m bits set: -m·ln(1-k/m) targets), so memory stays bounded.
   * A `work` policy's are kept apart, so a day of page views cannot push its caps out.
   */
  type Sketch = { until: number; seen: Set<number> | Uint8Array; count: number };
  const sketches = new Map<string, Sketch>();
  const workSketches = new Map<string, Sketch>();
  const bitOf = (hash: number) => [(hash % SKETCH_BITS) >> 3, 1 << ((hash % SKETCH_BITS) & 7)] as const;
  const keys = new Map<string, Uint8Array>();
  /** The site's successes by `day|policy`, eight days: nothing of a client. */
  const totals = new Map<string, number>();
  const dayOf = (time: number) => toDayString(new Date(time));
  const firstDay = dayOf(now());
  let lastSweep = now();

  function sweep(time: number): void {
    if (time - lastSweep < MINUTE) return;
    lastSweep = time;
    for (const map of [counters, sketches, workSketches])
      for (const [id, entry] of map) if (time >= entry.until) map.delete(id);
    for (const key of keys.keys()) if (!key.endsWith(dayOf(time))) keys.delete(key);
    for (const key of totals.keys()) if (key < dayOf(time - 8 * DAY)) totals.delete(key);
  }

  function mac(endpoint: string, subject: string, time: number): Buffer {
    const keyId = `${endpoint}|${dayOf(time)}`;
    let key = keys.get(keyId);
    if (!key) {
      key = deriveEndpointDayKey(endpoint, dayOf(time));
      keys.set(keyId, key);
    }
    return createHmac("sha256", key).update(subject).digest();
  }
  const id = (endpoint: string, subject: string, time: number) =>
    `${endpoint}|${mac(endpoint, subject, time).toString("base64url")}`;

  /** Adds `entry`, making room when `map` is full by dropping the oldest (`sweep` drops expired ones). */
  function make<T>(map: Map<string, T>, key: string, entry: T, most: number): void {
    if (!map.has(key) && map.size >= most) map.delete(map.keys().next().value!);
    map.set(key, entry);
  }
  const live = <T extends { until: number }>(entry: T | undefined, time: number) =>
    entry && time < entry.until ? entry : undefined;
  function add(key: string, windowMilliseconds: number, time: number): number {
    const counter = live(counters.get(key), time);
    if (counter) return ++counter.count;
    make(counters, key, { count: 1, until: time + windowMilliseconds }, MAX_COUNTERS);
    return 1;
  }

  /**
   * One `surge` line the first time a policy's day passes `SURGE_MULTIPLE` times the median of the seven before
   * (and `SURGE_MINIMUM`). Only days this process saw count, three at least: a restart forgets them.
   */
  function surge(policy: string, time: number): void {
    const key = (at: number) => `${dayOf(at)}|${policy}`;
    const total = (totals.get(key(time)) ?? 0) + 1;
    totals.set(key(time), total);
    const days = [1, 2, 3, 4, 5, 6, 7].map((back) => time - back * DAY).filter((at) => dayOf(at) > firstDay);
    const median = days.map((at) => totals.get(key(at)) ?? 0).sort((a, b) => a - b)[days.length >> 1];
    if (days.length >= 3 && total === Math.max(SURGE_MINIMUM, SURGE_MULTIPLE * median!) + 1)
      alert(`surge policy=${policy} total=${total} median=${median} multiple=${SURGE_MULTIPLE}`);
  }

  return {
    size: () => counters.size,
    allow(policy, subject, { target, mode } = {}) {
      const time = now();
      sweep(time);
      const rule = currentRules()[policy];
      const { network } = subject;
      if (mode === undefined && rule.limit !== Infinity) {
        // An IPv6 client also counts against its /48 (one holder has 65,536 /64s), but only within its own limit, so
        // it cannot use up its neighbours' share; a /48 over its limit is refused before any /64 counts.
        const wideKey = network && id(`${policy}@48`, network, time);
        const wideLimit = rule.limit * WIDE_PREFIX_FACTOR;
        if (wideKey && (live(counters.get(wideKey), time)?.count ?? 0) >= wideLimit) return err("rate-limited");
        if (add(id(policy, subject.key, time), rule.windowMilliseconds, time) > rule.limit) return err("rate-limited");
        if (wideKey && add(wideKey, rule.windowMilliseconds, time) > wideLimit) return err("rate-limited");
      }
      // The ladder, the client's own and its /48's (8x wider); a `work` policy counts only its successes.
      const counting = mode === "done" || (mode === undefined && !rule.work);
      const hash = target === undefined ? undefined : mac(`${policy}/target`, target, time).readUInt32BE(0);
      const targets = rule.work ? workSketches : sketches;
      let steps = 0;
      for (const [client, factor, suffix] of [
        [subject.key, 1, ""],
        [network, WIDE_PREFIX_FACTOR, "@48"],
      ] as const)
        for (const [name, soft, hard, window] of [
          ["hour", rule.hourly, undefined, HOUR],
          ["day", rule.daily, rule.hard, DAY - (time % DAY)], // the day ends with its keys, at midnight UTC
          ["distinct", rule.distinct, rule.distinctHard, DAY - (time % DAY)],
        ] as const) {
          if (client === undefined || (soft === undefined && hard === undefined)) continue;
          const key = id(`${policy}${suffix}/${name}`, client, time);
          const entry = live(targets.get(key), time);
          const distinct = name === "distinct";
          const [byte, mask] = bitOf(hash ?? 0);
          const seen =
            distinct &&
            (hash === undefined ||
              (entry?.seen instanceof Set ? entry.seen.has(hash) : ((entry?.seen[byte] ?? 0) & mask) !== 0));
          const current = !distinct
            ? (live(counters.get(key), time)?.count ?? 0)
            : entry?.seen instanceof Uint8Array
              ? sketchEstimate(entry.count)
              : (entry?.count ?? 0);
          const next = current + (seen ? 0 : 1);
          if (hard !== undefined && next > hard * factor) return err("daily-limit");
          if (soft !== undefined && next > soft * factor)
            steps = Math.max(steps, Math.ceil(Math.log2(next / (soft * factor))));
          if (!counting || seen) continue;
          if (!distinct) add(key, window, time);
          else {
            const exact = hard !== undefined && hard * factor <= MAX_EXACT;
            const fresh = entry ?? {
              until: time + window,
              seen: exact ? new Set<number>() : new Uint8Array(SKETCH_BITS / 8),
              count: 0,
            };
            if (!entry) make(targets, key, fresh, MAX_SKETCHES);
            if (fresh.seen instanceof Set) fresh.seen.add(hash!);
            else fresh.seen[byte]! |= mask;
            fresh.count++;
          }
        }
      if (counting) surge(policy, time);
      return ok(steps);
    },
  };
}

/** Counters (about 150 bytes each) and sketches (about 900 bytes, measured) kept at once, per table. */
const MAX_COUNTERS = 100_000;
const MAX_SKETCHES = 20_000;
const SKETCH_BITS = 4_096;
/** A full sketch reads as the most it can tell apart (about 34,000), so a higher hard limit never refuses on it. */
const sketchEstimate = (bitsSet: number) =>
  Math.round(-SKETCH_BITS * Math.log(1 - Math.min(bitsSet, SKETCH_BITS - 1) / SKETCH_BITS));
/** Up to this many targets a distinct count is exact (a sketch could merge two of 30 about one time in ten). */
const MAX_EXACT = 64;
const SURGE_MULTIPLE = 5;
const SURGE_MINIMUM = 100;

/** How many /64 clients' worth of requests one /48 may make. */
const WIDE_PREFIX_FACTOR = 8;

/**
 * The client a limit counts against: an IPv4 address, or an IPv6 address's /64 (one user gets a
 * whole /64, so counting single addresses would let one person rotate freely). Anything else is one client.
 */
export function rateSubject(address: string): RateSubject {
  if (isIP(address) === 4) return { key: address };
  if (isIP(address) !== 6) return { key: "invalid-ip" };
  // URL uses the platform's IPv6 parser, normalizing mixed and expanded spellings. It refuses a zone
  // (`fe80::1%eth0`), which names the local interface and is no part of who the client is.
  address = new URL(`http://[${address.replace(/%.*$/, "")}]/`).hostname.slice(1, -1);
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = address.includes("::")
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  const words = full.map((part) => Number.parseInt(part, 16));
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff)
    return { key: [words[6]! >> 8, words[6]! & 255, words[7]! >> 8, words[7]! & 255].join(".") };
  const groups = full.slice(0, 4).map((part) => part.toLowerCase().replace(/^0+(?=.)/, ""));
  return { key: `${groups.join(":")}::/64`, network: `${groups.slice(0, 3).join(":")}::/48` };
}
