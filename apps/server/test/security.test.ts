// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { randomBytes, toBase64Url, utf8 } from "@petitions/crypto";
import { createRateLimiter, rateSubject } from "../src/security/rate-limit.ts";
import { isFresh } from "@petitions/core";
import { createSessionCodec } from "../src/security/session.ts";
import { createSecretBox } from "../src/security/secret-box.ts";

const allowed = { ok: true, value: 0 };

describe("rate limiter", () => {
  it("isolates endpoint counters, rotates daily keys and expires counters", () => {
    const seen: string[] = [];
    let now = Date.parse("2026-10-25T10:00:00Z");
    const base = randomBytes(32);
    const limiter = createRateLimiter(
      (endpoint, day) => {
        seen.push(`${endpoint}|${day}`);
        return createHmac("sha256", base).update(`${endpoint}|${day}`).digest();
      },
      {
        submit: { limit: 2, windowMilliseconds: 60_000 },
        withdraw: { limit: 3, windowMilliseconds: 60_000 },
        other: { limit: 3, windowMilliseconds: 60_000 },
      },
      () => now,
    );
    expect([
      limiter.allow("submit", rateSubject("192.0.2.1")),
      limiter.allow("submit", rateSubject("192.0.2.1")),
      limiter.allow("submit", rateSubject("192.0.2.1")),
    ]).toEqual([allowed, allowed, { ok: false, error: "rate-limited" }]);
    expect(limiter.allow("withdraw", rateSubject("192.0.2.1"))).toEqual(allowed);
    expect(limiter.allow("submit", rateSubject("192.0.2.2"))).toEqual(allowed);
    expect(seen).toEqual(["submit|2026-10-25", "withdraw|2026-10-25"]);
    expect(limiter.size()).toBe(3);
    now += 61_000;
    expect(limiter.allow("submit", rateSubject("192.0.2.1"))).toEqual(allowed);
    now += 86_400_000;
    limiter.allow("submit", rateSubject("192.0.2.1"));
    expect(seen.at(-1)).toBe("submit|2026-10-26");
    now += 120_000;
    limiter.allow("other", rateSubject("192.0.2.9"));
    expect(limiter.size()).toBeLessThanOrEqual(2);
  });
});

describe("sessions", () => {
  it("round-trips, expires and rejects tampering", () => {
    const codec = createSessionCodec(randomBytes(32));
    const now = new Date("2026-10-25T10:00:00Z");
    const session = { accountId: "acc", userVerifiedAt: now, expiresAt: new Date(now.getTime() + 3_600_000) };
    const passkey = { kind: "passkey", credentialId: "recovery" } as const;
    const cookie = codec.encode({ ...session, verifiedWith: passkey });
    // A passkey whose credential id reads "recovery" is still that passkey.
    expect(codec.decode(cookie, now)).toMatchObject({ accountId: "acc", verifiedWith: passkey });
    const recovery = { kind: "recovery", recoveryPublicKey: "key" } as const;
    expect(codec.decode(codec.encode({ ...session, verifiedWith: recovery }), now)).toMatchObject({
      verifiedWith: recovery,
    });
    expect(codec.decode(cookie, new Date(now.getTime() + 7_200_000))).toBeUndefined();
    expect(codec.decode(`${cookie}x`, now)).toBeUndefined();
    expect(codec.decode(cookie.replace(/^./, "A"), now)).toBeUndefined();
    expect(codec.decode(undefined, now)).toBeUndefined();
    expect(codec.decode("nodot", now)).toBeUndefined();
    expect(createSessionCodec(randomBytes(32)).decode(cookie, now)).toBeUndefined();
  });

  it("keeps the moment the user was verified, so a step-up window lasts its full length", () => {
    const codec = createSessionCodec(randomBytes(32));
    const verified = new Date("2026-10-25T10:00:59Z");
    const verifiedWith = { kind: "passkey", credentialId: "credential" } as const;
    const cookie = codec.encode({
      accountId: "acc",
      userVerifiedAt: verified,
      expiresAt: new Date(verified.getTime() + 3_600_000),
      verifiedWith,
    });
    const later = new Date(verified.getTime() + 4.5 * 60_000);
    expect(isFresh(codec.decode(cookie, later), later, 5)).toBe(true);
  });

  it("refuses a correctly signed cookie whose fields are not what a session holds, or that has more parts", () => {
    const key = randomBytes(32);
    const codec = createSessionCodec(key);
    const now = new Date("2026-10-25T10:00:00Z");
    const at = now.getTime();
    const signed = (payload: unknown) => {
      const body = toBase64Url(utf8(JSON.stringify(payload)));
      return `${body}.${toBase64Url(createHmac("sha256", key).update(body).digest())}`;
    };
    const sound = { a: "acc", v: at, e: at + 3_600_000, k: "passkey", w: "credential" };
    expect(codec.decode(signed(sound), now)).toMatchObject({ accountId: "acc" });
    // A cookie that does not name what verified the user, and how, is no session.
    const { k: _kind, ...unnamed } = sound;
    for (const payload of [
      { ...sound, a: 5 },
      { ...sound, a: "" },
      { ...sound, v: "now" },
      { ...sound, v: 1.5 },
      { ...sound, e: null },
      unnamed,
      { ...sound, k: "device" },
      { ...sound, w: "" },
      { ...sound, w: 7 },
      ["acc", at, at + 3_600_000, "passkey", "credential"],
      null,
    ])
      expect(codec.decode(signed(payload), now), JSON.stringify(payload)).toBeUndefined();
    expect(codec.decode(`${signed(sound)}.extra`, now)).toBeUndefined();
  });
});

describe("secret box", () => {
  it("seals per context and MACs per context", async () => {
    const box = await createSecretBox(randomBytes(32));
    const sealed = await box.seal(utf8("x"), "a");
    expect(await box.open(sealed, "a")).toEqual(utf8("x"));
    await expect(box.open(sealed, "b")).rejects.toThrow();
    expect(await box.mac("a", utf8("m"))).not.toEqual(await box.mac("b", utf8("m")));
    await expect(createSecretBox(new Uint8Array(8))).rejects.toThrow(RangeError);
  });
});

describe("rate-limit subjects and categories", () => {
  it("does not let one IPv6 client over its limit use up the share of others in its /48", () => {
    const limiter = createRateLimiter(
      (endpoint, day) => createHmac("sha256", "k").update(`${endpoint}|${day}`).digest(),
      { read: { limit: 2, windowMilliseconds: 60_000 } },
      () => Date.parse("2026-10-25T10:00:00Z"),
    );
    // One client keeps asking long after it is refused: far more than the /48 allows in all.
    const noisy = Array.from({ length: 100 }, () => limiter.allow("read", rateSubject("2001:db8:1:1::1")));
    expect(noisy.filter((verdict) => verdict.ok)).toHaveLength(2);
    expect(limiter.allow("read", rateSubject("2001:db8:1:2::1"))).toEqual(allowed);
    // A holder of the whole /48 is still held to the wider limit across its /64s.
    const rotating = Array.from({ length: 40 }, (_, index) =>
      limiter.allow("read", rateSubject(`2001:db8:2:${index}::1`)),
    );
    expect(rotating.filter((verdict) => verdict.ok)).toHaveLength(16);
  });

  it("keeps nothing more for the /64s of a /48 that is over its limit", () => {
    const limiter = createRateLimiter(
      (endpoint, day) => createHmac("sha256", "k").update(`${endpoint}|${day}`).digest(),
      { read: { limit: 2, windowMilliseconds: 60_000 } },
      () => Date.parse("2026-10-25T10:00:00Z"),
    );
    for (let index = 0; index < 16; index++) limiter.allow("read", rateSubject(`2001:db8:3:${index}::1`));
    const kept = limiter.size();
    for (let index = 16; index < 1000; index++)
      expect(limiter.allow("read", rateSubject(`2001:db8:3:${index}::1`)).ok).toBe(false);
    expect(limiter.size()).toBe(kept);
  });

  it("keeps at most a bounded number of counters, however many addresses ask", () => {
    const limiter = createRateLimiter(
      (endpoint, day) => createHmac("sha256", "k").update(`${endpoint}|${day}`).digest(),
      { read: { limit: 2, windowMilliseconds: 60_000 } },
      () => Date.parse("2026-10-25T10:00:00Z"),
    );
    for (let index = 0; index < 100_100; index++)
      limiter.allow("read", rateSubject(`10.${index >> 16}.${(index >> 8) & 255}.${index & 255}`));
    expect(limiter.size()).toBeLessThanOrEqual(100_000);
    expect(limiter.allow("read", rateSubject("192.0.2.1"))).toEqual(allowed);
  });

  it("counts an IPv6 client by its /64 and an IPv4-mapped one as IPv4", async () => {
    const { rateSubject } = await import("../src/security/rate-limit.ts");
    expect(rateSubject("2001:db8:1:2:aaaa::1")).toEqual({ key: "2001:db8:1:2::/64", network: "2001:db8:1::/48" });
    expect(rateSubject("2001:0db8:0001:0002:ffff:0:0:9")).toEqual(rateSubject("2001:db8:1:2:aaaa::1"));
    expect(rateSubject("2001:db8::7")).toEqual({ key: "2001:db8:0:0::/64", network: "2001:db8:0::/48" });
    expect(rateSubject("::ffff:192.0.2.9")).toEqual({ key: "192.0.2.9" });
    expect(rateSubject("192.0.2.9")).toEqual({ key: "192.0.2.9" });
  });

  it("counts every value that is no address as one client, so rotating junk earns no fresh limit", async () => {
    const { rateSubject } = await import("../src/security/rate-limit.ts");
    expect(rateSubject("junk-1")).toEqual(rateSubject("999.0.2.9"));
    expect(rateSubject("junk-1")).toEqual(rateSubject("2001:db8::zz"));
    expect(rateSubject("junk-1")).not.toEqual(rateSubject("192.0.2.9"));
  });

  it("reads the proxy's own entry in X-Forwarded-For, with or without a port", async () => {
    const { forwardedAddress } = await import("../src/http.ts");
    expect(forwardedAddress("203.0.113.5, 192.0.2.9")).toBe("192.0.2.9");
    // A port is no part of who the client is; left on, every such client would count as one.
    expect(forwardedAddress("192.0.2.9:4711")).toBe("192.0.2.9");
    expect(forwardedAddress("[2001:db8::1]:4711")).toBe("2001:db8::1");
    expect(forwardedAddress("[2001:db8::1]")).toBe("2001:db8::1");
    expect(forwardedAddress("2001:db8::1")).toBe("2001:db8::1");
    // An empty last entry is skipped, not taken for a missing header.
    expect(forwardedAddress("192.0.2.9, ")).toBe("192.0.2.9");
    expect(forwardedAddress(" , ")).toBeUndefined();
    expect(forwardedAddress(undefined)).toBeUndefined();
  });

  it("takes X-Forwarded-For only from a proxy on a loopback or private address", async () => {
    const { clientAddress } = await import("../src/http.ts");
    const request = (peer: string | undefined) =>
      ({
        req: { header: (name: string) => (name === "x-forwarded-for" ? "198.51.100.7" : undefined) },
        env: peer === undefined ? undefined : { incoming: { socket: { remoteAddress: peer } } },
      }) as unknown as Parameters<typeof clientAddress>[0];
    for (const proxy of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.4",
      "192.168.1.1",
      "169.254.3.4",
      "100.64.0.9",
      "::1",
      "fd12::3",
      "fe80::1",
      "::ffff:10.0.0.2",
      "::ffff:127.0.0.1",
    ])
      expect(clientAddress(request(proxy), true).key).toBe("198.51.100.7");
    // A client that reaches the app port directly counts as itself, whatever header it sends.
    expect(clientAddress(request("203.0.113.5"), true).key).toBe("203.0.113.5");
    expect(clientAddress(request("::ffff:203.0.113.5"), true).key).toBe("203.0.113.5");
    expect(clientAddress(request("172.32.0.1"), true).key).toBe("172.32.0.1");
    expect(clientAddress(request("100.128.0.1"), true).key).toBe("100.128.0.1");
    expect(clientAddress(request("2001:db8::1"), true).key).toBe("2001:db8:0:0::/64");
    // With no connection there is no proxy to trust.
    expect(clientAddress(request(undefined), true).key).toBe("invalid-ip");
    expect(clientAddress(request("10.1.2.3"), false).key).toBe("10.1.2.3");
  });

  it("takes X-Forwarded-For only from the proxies the operator lists, when it lists them", async () => {
    const { clientAddress, proxyList } = await import("../src/http.ts");
    const request = (peer: string) =>
      ({
        req: { header: (name: string) => (name === "x-forwarded-for" ? "198.51.100.7" : undefined) },
        env: { incoming: { socket: { remoteAddress: peer } } },
      }) as unknown as Parameters<typeof clientAddress>[0];
    const listed = proxyList(["10.0.0.5", "10.0.1.0/24", "fd00::/64"]);
    for (const proxy of ["10.0.0.5", "10.0.1.200", "::ffff:10.0.0.5", "fd00::7"])
      expect(clientAddress(request(proxy), listed).key).toBe("198.51.100.7");
    // Another host on the same private network is not a listed proxy: it counts as itself.
    expect(clientAddress(request("10.0.0.6"), listed).key).toBe("10.0.0.6");
    expect(clientAddress(request("192.168.1.1"), listed).key).toBe("192.168.1.1");
    for (const entry of ["proxy.internal", "10.0.0.5/33", "10.0.0.0/x", "fd00::/129", ""])
      expect(() => proxyList([entry])).toThrow("TRUST_PROXY");
  });
});
