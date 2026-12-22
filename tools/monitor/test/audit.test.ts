// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { BUNDLE_NAMES } from "@petitions/core/bundles";
import {
  canonicalBytes,
  canonicalize,
  chainHash,
  computeVersionHash,
  fromHex,
  GENESIS_HASH,
  LABELS,
  labelledHash,
  publishChallenge,
  sha256,
  toBase64Url,
  toHex,
  utf8,
} from "@petitions/crypto";
import { buildGroup } from "@petitions/crypto/semaphore-identity";
import { mergeCheckpoint, readBody, readWholeLog, type MonitorState } from "../src/checks.ts";
import { runChecks } from "@petitions/test-helpers/monitor";
import { testAssertion, testPasskey, type TestPasskey } from "@petitions/test-helpers/passkeys";

describe("monitor audit", () => {
  /** `author`: the passkey the publication is signed with, when it is signed. */
  async function fixture(author?: { coseKey: Uint8Array; signer: Pick<TestPasskey, "sign"> }) {
    const id = "11111111-1111-4111-8111-111111111111";
    const document = {
      petitionId: id,
      title: "Original",
      author: { credentialPublicKey: toBase64Url(author?.coseKey ?? new Uint8Array(32)) },
    };
    const versionHash = toHex(await computeVersionHash(document));
    const hashes = ["00", "11", "22"].map((byte) => byte.repeat(32));
    const challenge = await publishChallenge(
      fromHex(versionHash),
      ...(hashes.map(fromHex) as [Uint8Array, Uint8Array, Uint8Array]),
    );
    const body = {
      versionHash,
      credentialPublicKey: document.author.credentialPublicKey,
      undertakingHash: hashes[0]!,
      authorCiphertextHash: hashes[1]!,
      authorStatementHash: hashes[2]!,
      assertion: author
        ? await testAssertion(author.signer, challenge, "https://peticoes.test")
        : { authenticatorData: "", clientDataJSON: "", signature: "" },
    };
    const payload = canonicalize({ kind: "publish", petitionId: id, day: "2026-10-25", data: body });
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, GENESIS_HASH, utf8(payload)));
    const log = { seq: 1, kind: "publish", petitionId: id, payload, entryHash };
    const submissionHash = toHex(await chainHash(LABELS.submissionsLog, GENESIS_HASH, new Uint8Array(32).fill(0x11)));
    const bundle = "test bundle";
    const integrity = `sha384-${createHash("sha384").update(bundle).digest("base64")}`;
    const manifest = {
      entries: Object.fromEntries(BUNDLE_NAMES.map((name) => [name, { file: `${name}.js`, integrity }])),
    };
    const responses: Record<string, unknown> = {
      "/static/build/manifest.json": manifest,
      "/api/transparency": { entries: [log], next: null },
      "/api/tickets/keys": { keys: [] },
      "/api/groups/members": { latest: null },
      [`/api/petitions/${id}/document`]: { petitionId: id, document: JSON.stringify(document), versionHash },
      [`/api/petitions/${id}/submissions-log`]: {
        entries: [{ seq: 1, ciphertextHash: body.authorCiphertextHash, entryHash: submissionHash }],
        next: null,
      },
    };
    const paths: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith(".js")) return new Response(bundle);
      if (path in responses) return Response.json(responses[path]);
      // The site's own answer for a petition it does not serve.
      if (path.endsWith("/document")) return Response.json({ error: "petition-not-found" }, { status: 404 });
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    const previous = {
      transparencyHead: { seq: 1, entryHash },
      submissionHeads: { [id]: { seq: 1, entryHash: submissionHash } },
    };
    return {
      id,
      log,
      responses,
      paths,
      options: { site: "https://peticoes.test", fetcher },
      previous,
    };
  }

  it("checks an author's ML-DSA or ES384 publication signature, and finds another key's signature false", async () => {
    for (const algorithm of ["ML-DSA-44", "ML-DSA-87", "ES384"] as const) {
      const passkey = await testPasskey(algorithm);
      const other = await testPasskey(algorithm);
      for (const [signer, valid] of [
        [passkey, true],
        [other, false],
      ] as const) {
        const f = await fixture({ coseKey: passkey.coseKey, signer });
        const result = await runChecks(f.options, f.previous);
        expect(result.findings).toContainEqual({
          check: `publish ${f.id}`,
          ok: valid,
          detail: valid ? "author signature valid" : "author signature does not verify",
        });
      }
    }
  });

  it("reports a failed intake probe while continuing the public audit", async () => {
    const f = await fixture();
    const result = await runChecks(
      {
        ...f.options,
        checkIntake: true,
        fetcher: ((input: string | URL | Request) =>
          String(input).endsWith("/readyz/intake")
            ? Promise.resolve(new Response("not ready", { status: 503 }))
            : f.options.fetcher(input)) as typeof fetch,
      },
      f.previous,
    );
    expect(result.findings).toContainEqual({ check: "scratch intake", ok: false, detail: "HTTP 503" });
    expect(f.paths).toContain("/static/build/manifest.json");
  });

  it("reports a clock answer without a complete-through time", async () => {
    const f = await fixture();
    const result = await runChecks(
      {
        ...f.options,
        checkIntake: true,
        fetcher: (async (input: string | URL | Request) => {
          if (String(input).endsWith("/readyz/intake")) return new Response("ready");
          if (String(input).endsWith("/api/clock")) return Response.json({});
          return f.options.fetcher(input);
        }) as typeof fetch,
      },
      f.previous,
    );
    expect(result.findings).toContainEqual({
      check: "publication completeness",
      ok: false,
      detail: "no valid complete-through time",
    });
  });

  it("says a provisional cutoff as a warning, not a failure, while intake is ready", async () => {
    const f = await fixture();
    const completeThrough = "2026-10-25T10:00:00.000Z";
    const result = await runChecks(
      {
        ...f.options,
        checkIntake: true,
        fetcher: (async (input: string | URL | Request) => {
          if (String(input).endsWith("/readyz/intake")) return new Response("ready");
          if (String(input).endsWith("/api/clock"))
            return Response.json(
              {},
              {
                headers: {
                  "x-petitions-counts": "provisional",
                  "x-petitions-complete-through": completeThrough,
                },
              },
            );
          return f.options.fetcher(input);
        }) as typeof fetch,
      },
      f.previous,
    );
    expect(result.findings).toContainEqual({
      check: "publication completeness",
      ok: true,
      warning: true,
      detail: `provisional, complete through ${completeThrough}`,
    });
    expect(f.paths).toContain("/api/transparency");
  });

  it("fails when an externally pinned or required bundle is omitted", async () => {
    const f = await fixture();
    f.responses["/static/build/manifest.json"] = { entries: {} };
    const result = await runChecks(
      { ...f.options, expectedBundles: { sign: "sha384-pinned", custom: "sha384-custom" } },
      f.previous,
    );
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "bundle sign", ok: false }));
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "bundle custom", ok: false }));
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "bundle style", ok: false }));
  });

  it("reports an answer that stops a check as a failed check, and runs the other checks", async () => {
    const f = await fixture();
    Reflect.deleteProperty(f.responses, "/api/tickets/keys");
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual({
      check: "keys",
      ok: false,
      detail: "stopped: /api/tickets/keys: HTTP 404",
    });
    expect(result.findings).toContainEqual(expect.objectContaining({ check: `submissions ${f.id}`, ok: true }));
  });

  it("detects replaced prover bytes even when the served manifest is changed too", async () => {
    const f = await fixture();
    const manifest = f.responses["/static/build/manifest.json"] as {
      entries: Record<string, { file: string; integrity: string }>;
    };
    const pinned = manifest.entries["semaphore-wasm"]!.integrity;
    const replacement = "changed prover artifact";
    manifest.entries["semaphore-wasm"]!.integrity =
      `sha384-${createHash("sha384").update(replacement).digest("base64")}`;
    const result = await runChecks(
      {
        ...f.options,
        expectedBundles: { "semaphore-wasm": pinned },
        fetcher: (async (input) =>
          String(input).endsWith("semaphore-wasm.js")
            ? new Response(replacement)
            : f.options.fetcher(input)) as typeof fetch,
      },
      f.previous,
    );
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "bundle semaphore-wasm", ok: true }));
    expect(result.findings).toContainEqual(
      expect.objectContaining({ check: "bundle semaphore-wasm published hash", ok: false }),
    );
  });

  it("does not trust an outer kind that differs from the chained payload", async () => {
    const f = await fixture();
    f.log.kind = "change";
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "transparency metadata 1", ok: false }));
    expect(f.paths).toContain(`/api/petitions/${f.id}/submissions-log`);
    expect(result.findings).toContainEqual(expect.objectContaining({ check: `submissions ${f.id}`, ok: true }));
  });

  it("alarms on a petition whose publication is logged twice", async () => {
    const f = await fixture();
    // The same publication chained again as a second entry.
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, utf8ToChain(f.log.entryHash), utf8(f.log.payload)));
    f.responses["/api/transparency"] = { entries: [f.log, { ...f.log, seq: 2, entryHash }], next: null };
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual({ check: `publish ${f.id}`, ok: false, detail: "logged more than once" });
    expect(result.findings).toContainEqual(expect.objectContaining({ check: "transparency chain", ok: true }));
  });

  it("warns of an entry whose payload it cannot read, which still chains, and passes", async () => {
    const f = await fixture();
    const failed = (findings: { ok: boolean }[]) => findings.filter((finding) => !finding.ok);
    const before = failed((await runChecks(f.options, f.previous)).findings);
    // The publication fields sit at the top level of the payload.
    const { data, ...fields } = JSON.parse(f.log.payload) as Record<string, unknown>;
    const payload = canonicalize({ ...fields, ...(data as object) });
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, utf8ToChain(f.log.entryHash), utf8(payload)));
    f.responses["/api/transparency"] = { entries: [f.log, { ...f.log, seq: 2, payload, entryHash }], next: null };
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual({
      check: "transparency entry 2",
      ok: true,
      warning: true,
      detail: "chains, but this monitor cannot read its payload",
    });
    // Read, it would be a second publication of the petition: nothing fails that did not before.
    expect(failed(result.findings)).toEqual(before);
  });

  it("warns of an entry saying the site was restored with rescue options, and passes", async () => {
    const f = await fixture();
    const failed = (findings: { ok: boolean }[]) => findings.filter((finding) => !finding.ok);
    const before = failed((await runChecks(f.options, f.previous)).findings);
    const payload = canonicalize({
      kind: "recovered",
      petitionId: null,
      day: "2026-11-30",
      data: {
        archiveDigest: "d",
        archiveRelease: "r1",
        previousHead: f.log.entryHash,
        previousSeq: 1,
        rescues: ["log"],
      },
    });
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, utf8ToChain(f.log.entryHash), utf8(payload)));
    const recovered = { seq: 2, kind: "recovered", petitionId: null, payload, entryHash };
    f.responses["/api/transparency"] = { entries: [f.log, recovered], next: null };
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual({
      check: "transparency entry 2",
      ok: true,
      warning: true,
      detail:
        "the site was restored from an archive with rescue options (log); the entries after it announce again what they kept",
    });
    expect(failed(result.findings)).toEqual(before);
  });

  describe("a log restarted from an archive", () => {
    /** The site's log retired as retired log 1, and a new one that starts by naming its entry `previousSeq`. */
    async function restarted(f: Awaited<ReturnType<typeof fixture>>, previousHead = f.log.entryHash) {
      const payload = canonicalize({
        kind: "recovered",
        petitionId: null,
        day: "2026-11-30",
        data: {
          archiveDigest: "d",
          archiveRelease: "r1",
          previousHead,
          previousSeq: 1,
          retiredGeneration: 1,
          rescues: ["restart"],
        },
      });
      const first = toHex(await chainHash(LABELS.transparencyLog, GENESIS_HASH, utf8(payload)));
      const again = toHex(await chainHash(LABELS.transparencyLog, utf8ToChain(first), utf8(f.log.payload)));
      f.responses["/api/transparency/retired"] = { entries: [f.log], next: null };
      f.responses["/api/transparency"] = {
        entries: [
          { seq: 1, kind: "recovered", petitionId: null, payload, entryHash: first },
          { ...f.log, seq: 2, entryHash: again },
        ],
        next: null,
      };
    }
    /** The transparency log's failures: the fixture serves no bundles, which fails apart. */
    const failed = (findings: { check: string; ok: boolean }[]) =>
      findings.filter((finding) => !finding.ok && finding.check.startsWith("transparency"));

    it("is accepted when its first entry follows the head this monitor kept, unchanged in the retired log", async () => {
      const f = await fixture();
      await restarted(f);
      const { findings, state } = await runChecks(f.options, f.previous);
      expect(failed(findings)).toEqual([]);
      expect(findings).toContainEqual({
        check: "transparency restarted",
        ok: true,
        alert: true,
        detail:
          "the site started a new log on 2026-11-30 from an archive. The log this monitor checked is retired log 1, unchanged through entry 1, and the new log's first entry follows its entry 1: check with the operator why the log was retired",
      });
      expect(f.paths).toContain("/api/transparency/retired");
      // The next run checks the new log from its own head, which a checkpoint of the old one never overrides.
      expect(state).toMatchObject({ generation: 1, transparencyHead: { seq: 2 }, transparencyHistory: [{ seq: 2 }] });
      expect(mergeCheckpoint(f.previous, state)).toEqual(state);
      expect(mergeCheckpoint(state, f.previous)).toEqual(state);
      const next = await runChecks(f.options, state);
      expect(failed(next.findings)).toEqual([]);
      expect(next.findings).not.toContainEqual(expect.objectContaining({ alert: true }));
    });

    it("fails as any other new log when it does not follow the head this monitor kept", async () => {
      const f = await fixture();
      await restarted(f, "ff".repeat(32));
      const { findings } = await runChecks(f.options, f.previous);
      expect(failed(findings)).toEqual([
        {
          check: "transparency only grows",
          ok: false,
          detail: "entry 1 changed or vanished, and the new log does not follow it",
        },
      ]);
      expect(findings).not.toContainEqual(expect.objectContaining({ alert: true }));
    });

    it("fails when the retired log no longer holds the head this monitor kept", async () => {
      const f = await fixture();
      await restarted(f);
      f.responses["/api/transparency/retired"] = { entries: [{ ...f.log, payload: "{}" }], next: null };
      expect(failed((await runChecks(f.options, f.previous)).findings)).toEqual([
        expect.objectContaining({ check: "transparency only grows", ok: false }),
      ]);
    });
  });

  it("gives every request a time limit and follows no redirect", async () => {
    const f = await fixture();
    const inits: (RequestInit | undefined)[] = [];
    await runChecks(
      {
        ...f.options,
        fetcher: ((input, init) => {
          inits.push(init);
          return f.options.fetcher(input);
        }) as typeof fetch,
      },
      f.previous,
    );
    expect(inits.length).toBeGreaterThan(5);
    for (const init of inits) expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
  });

  it("detects a served document replaced with a new self-consistent hash", async () => {
    const f = await fixture();
    const document = { petitionId: f.id, title: "Substitution", author: { credentialPublicKey: "other" } };
    f.responses[`/api/petitions/${f.id}/document`] = {
      petitionId: f.id,
      document: JSON.stringify(document),
      versionHash: toHex(await computeVersionHash(document)),
    };
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual(expect.objectContaining({ check: `document ${f.id}`, ok: false }));
  });

  /** Appends a moderation entry to the fixture's transparency log, chained after the publish entry. */
  async function moderate(f: Awaited<ReturnType<typeof fixture>>, action: string, category: string | null) {
    const payload = canonicalize({
      kind: "moderation",
      petitionId: f.id,
      day: "2026-10-26",
      data: { action, category },
    });
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, utf8ToChain(f.log.entryHash), utf8(payload)));
    const entry = { seq: 2, kind: "moderation", petitionId: f.id, payload, entryHash };
    f.responses["/api/transparency"] = { entries: [f.log, entry], next: null };
  }
  const utf8ToChain = (hex: string) => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));

  it("accepts a missing document only when a logged moderation action hid or removed it", async () => {
    const hidden = await fixture();
    Reflect.deleteProperty(hidden.responses, `/api/petitions/${hidden.id}/document`);
    expect((await runChecks(hidden.options, hidden.previous)).findings).toContainEqual(
      expect.objectContaining({ check: `document ${hidden.id}`, ok: false }),
    );
    await moderate(hidden, "unpublish", "under-review");
    expect((await runChecks(hidden.options, hidden.previous)).findings).toContainEqual(
      expect.objectContaining({
        check: `document ${hidden.id}`,
        ok: true,
        detail: "hidden for review by a logged moderation action",
      }),
    );

    const removedButServed = await fixture();
    await moderate(removedButServed, "remove", "spam");
    expect((await runChecks(removedButServed.options, removedButServed.previous)).findings).toContainEqual(
      expect.objectContaining({ check: `document ${removedButServed.id}`, ok: false }),
    );
    Reflect.deleteProperty(removedButServed.responses, `/api/petitions/${removedButServed.id}/document`);
    expect((await runChecks(removedButServed.options, removedButServed.previous)).findings).toContainEqual(
      expect.objectContaining({ check: `document ${removedButServed.id}`, ok: true }),
    );
  });

  it("never takes an unreadable document answer for a removal", async () => {
    const f = await fixture();
    await moderate(f, "remove", "spam");
    const path = `/api/petitions/${f.id}/document`;
    for (const answer of [
      () => new Response("unavailable", { status: 503 }),
      () => new Response("not json", { status: 404 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const options = {
        ...f.options,
        fetcher: (async (input: string | URL | Request) =>
          new URL(String(input)).pathname === path ? answer() : f.options.fetcher(input)) as typeof fetch,
      };
      expect((await runChecks(options, f.previous)).findings).toContainEqual(
        expect.objectContaining({ check: `document ${f.id}`, ok: false, detail: expect.stringContaining("could not") }),
      );
    }
  });

  it("reads a log only to its explicit end marker", async () => {
    const pages: Record<string, unknown> = { "/log?page=0": { entries: [], next: 1 } };
    const get = async <R>(path: string) => pages[path] as R;
    await expect(readWholeLog(get, "/log")).rejects.toThrow("page 0 is empty but points to 1");
    pages["/log?page=0"] = { entries: [1] };
    await expect(readWholeLog(get, "/log")).rejects.toThrow("page 0 points to undefined");
    pages["/log?page=0"] = { entries: [1], next: 1 };
    pages["/log?page=1"] = { entries: [2], next: null };
    expect(await readWholeLog<number>(get, "/log")).toEqual([1, 2]);
  });

  it("fails rather than forgetting a previously monitored petition", async () => {
    const f = await fixture();
    f.responses["/api/transparency"] = { entries: [], next: null };
    const result = await runChecks(f.options, f.previous);
    expect(result.findings).toContainEqual(expect.objectContaining({ check: `submissions ${f.id}`, ok: false }));
  });
});

describe("a site that stops, and runs that overlap", () => {
  const clockFetcher = (asOf: string, slotMinutes = 15) =>
    (async (input: string | URL | Request) => {
      if (String(input).endsWith("/readyz/intake")) return new Response("ready");
      if (String(input).endsWith("/api/clock")) return Response.json({ asOf, slotMinutes });
      const empty: Record<string, unknown> = {
        "/api/transparency": { entries: [], next: null },
        "/api/tickets/keys": { keys: [] },
        "/api/groups/members": { latest: null },
      };
      const path = new URL(String(input)).pathname;
      return path in empty ? Response.json(empty[path]) : new Response("missing", { status: 404 });
    }) as typeof fetch;
  const clockFinding = async (asOf: string, now: string, slotMinutes?: number) => {
    const result = await runChecks(
      {
        site: "https://peticoes.test",
        checkIntake: true,
        fetcher: clockFetcher(asOf, slotMinutes),
        now: () => new Date(now),
      },
      { transparencyHead: null, submissionHeads: {} },
    );
    return result.findings.find((finding) => finding.check === "clock fresh");
  };

  it("reports a public clock that has stopped advancing", async () => {
    const finding = await clockFinding("2026-10-25T08:00:00.000Z", "2026-10-25T10:07:00.000Z");
    expect(finding?.ok).toBe(false);
    expect(finding?.detail).toMatch(/stopped at 2026-10-25T08:00:00.000Z/);
  });

  it("accepts a clock at most one slot and the grace behind the monitor", async () => {
    expect((await clockFinding("2026-10-25T10:00:00.000Z", "2026-10-25T10:14:59.000Z"))?.ok).toBe(true);
    expect((await clockFinding("2026-10-25T10:00:00.000Z", "2026-10-25T10:20:00.000Z"))?.ok).toBe(true);
    expect((await clockFinding("2026-10-25T10:00:00.000Z", "2026-10-25T10:21:00.000Z"))?.ok).toBe(false);
  });

  it("does not let the site excuse a stopped clock by claiming a long slot, or a clock ahead of real time", async () => {
    // An hour is the longest slot a site can set: a claimed day counts as an hour.
    expect((await clockFinding("2026-10-25T08:00:00.000Z", "2026-10-25T09:04:00.000Z", 1440))?.ok).toBe(true);
    expect((await clockFinding("2026-10-25T08:00:00.000Z", "2026-10-25T09:06:00.000Z", 1440))?.ok).toBe(false);
    const ahead = await clockFinding("2026-10-25T12:00:00.000Z", "2026-10-25T10:00:00.000Z");
    expect(ahead?.ok).toBe(false);
    expect(ahead?.detail).toMatch(/120 minutes ahead/);
  });

  it("merges checkpoints as a join-semilattice (furthest log/submission heads, earliest unlogged sighting)", () => {
    const headArb = fc.integer({ min: 1, max: 50 }).map((seq) => ({ seq, entryHash: String(seq) }));
    const stateArb = fc.record({
      transparencyHead: fc.option(headArb),
      submissionHeads: fc.dictionary(fc.constantFrom("a", "b", "c"), headArb),
      unlogged: fc.dictionary(
        fc.constantFrom("g:1", "g:2", "g:3"),
        fc.integer({ min: 1, max: 500 }).map((seen) => ({ seen, root: "1" })),
      ),
    });
    fc.assert(
      fc.property(stateArb, stateArb, (left, right) => {
        const merged = mergeCheckpoint(left, right);
        expect(mergeCheckpoint(undefined, right)).toEqual(right);
        // Commutative & idempotent on heads and unlogged first-sightings.
        expect(merged).toEqual(mergeCheckpoint(right, left));
        expect(mergeCheckpoint(merged, merged)).toEqual(merged);
        // Monotone: transparency and submission heads never go backward; unlogged keeps the earliest sighting.
        expect(merged.transparencyHead?.seq ?? 0).toBe(
          Math.max(left.transparencyHead?.seq ?? 0, right.transparencyHead?.seq ?? 0),
        );
        for (const key of new Set([...Object.keys(left.submissionHeads), ...Object.keys(right.submissionHeads)]))
          expect(merged.submissionHeads[key]!.seq).toBe(
            Math.max(left.submissionHeads[key]?.seq ?? 0, right.submissionHeads[key]?.seq ?? 0),
          );
        for (const key of new Set([...Object.keys(left.unlogged ?? {}), ...Object.keys(right.unlogged ?? {})])) {
          const times = [left.unlogged?.[key]?.seen, right.unlogged?.[key]?.seen].filter((t) => t !== undefined);
          expect(merged.unlogged?.[key]?.seen).toBe(Math.min(...times));
        }
      }),
    );
  });
});

describe("what a server under check cannot make the monitor do", () => {
  it("stops reading an answer at the limit, whatever length the answer claims", async () => {
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    await expect(readBody(new Response(endless, { headers: { "content-length": "10" } }), 16 * 1024)).rejects.toThrow(
      "answer is longer than 16384 bytes",
    );
    expect((await readBody(new Response("ok"), 16)).toString()).toBe("ok");
    expect((await readBody(new Response(null, { status: 204 }), 16)).length).toBe(0);
  });

  it("gives up on a log whose pages never end", async () => {
    let asked = 0;
    const one = async <R>(path: string): Promise<R> => {
      asked++;
      const page = Number(new URL(path, "https://site.test").searchParams.get("page"));
      return { entries: [page], next: page + 1 } as R;
    };
    await expect(readWholeLog(one, "/api/transparency", 5)).rejects.toThrow(/more than 5 pages/);
    expect(asked).toBe(5);
  });
});

describe("a membership change the site leaves out of the log", () => {
  const start = Date.parse("2026-10-25T10:00:00.000Z");
  const group = buildGroup([]);
  group.addMember(1n);
  const root = group.root.toString();
  /** One run, `minutes` after the first, against a site that says its one unlogged change was made in `slot`. */
  const poll = async (
    minutes: number,
    previous: MonitorState,
    slot?: number,
    slotMinutes = 15,
    site: "shows" | "hides" | "logs" = "shows",
    siteSlotMinutes = slotMinutes,
  ) => {
    const now = new Date(start + minutes * 60_000);
    const madeIn = slot ?? Math.floor(now.getTime() / (slotMinutes * 60_000));
    const operationsHash = toHex(
      await labelledHash(LABELS.groupOperations, canonicalBytes([{ batchNo: 1, added: ["1"] }])),
    );
    const payload = canonicalize({
      kind: "group-roots",
      petitionId: null,
      day: "2026-10-25",
      data: {
        groupId: "members",
        slot: madeIn,
        slotMinutes,
        firstBatch: 1,
        lastBatch: 1,
        previousRoot: "0",
        operationsHash,
        finalRoot: root,
        size: 1,
      },
    });
    const entryHash = toHex(await chainHash(LABELS.transparencyLog, GENESIS_HASH, utf8(payload)));
    const logged = [{ seq: 1, kind: "group-roots", petitionId: null, payload, entryHash }];
    const served: Record<string, unknown> = {
      "/api/transparency": { entries: site === "logs" ? logged : [], next: null },
      "/api/tickets/keys": { keys: [] },
      // A site that hides the change serves the group as it was before it.
      "/api/groups/members":
        site === "hides"
          ? { latest: null }
          : { latest: { batchNo: 1, root, slotMinutes }, slotMinutes: siteSlotMinutes },
      "/api/groups/members/operations": {
        entries: [{ batchNo: 1, added: ["1"], root, size: 1, slot: madeIn }],
        next: null,
      },
    };
    const result = await runChecks(
      { site: "https://peticoes.test", now: () => now, fetcher: serving(served) },
      previous,
    );
    const finding = (check: string) => result.findings.find((found) => found.check === check);
    return { state: result.state, root: finding("members root")!, withdrawn: finding("members withdrawn change") };
  };
  const serving = (served: Record<string, unknown>) =>
    (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      return path in served ? Response.json(served[path]) : new Response("missing", { status: 404 });
    }) as typeof fetch;
  /** One run, `minutes` after the first, against a site that serves a change for each list of members and logs none. */
  const serveUnlogged = async (minutes: number, previous: MonitorState, changes: string[][]) => {
    const now = new Date(start + minutes * 60_000);
    const tree = buildGroup([]);
    const entries = changes.map((added, index) => {
      for (const member of added) tree.addMember(BigInt(member));
      const slot = Math.floor(start / (15 * 60_000));
      return { batchNo: index + 1, added, root: tree.root.toString(), size: tree.size, slot };
    });
    const served = {
      "/api/transparency": { entries: [], next: null },
      "/api/tickets/keys": { keys: [] },
      "/api/groups/members": { latest: { batchNo: entries.length, root: entries.at(-1)!.root }, slotMinutes: 15 },
      "/api/groups/members/operations": { entries, next: null },
    };
    const result = await runChecks(
      { site: "https://peticoes.test", now: () => now, fetcher: serving(served) },
      previous,
    );
    return { state: result.state, findings: result.findings };
  };
  const unseen: MonitorState = { transparencyHead: null, submissionHeads: {} };

  it("reports a change it saw unlogged that the site later serves with another root", async () => {
    const first = await serveUnlogged(0, unseen, [["1"]]);
    const rewritten = await serveUnlogged(5, first.state, [["2"]]);
    expect(rewritten.findings).toContainEqual({
      check: "members rewritten change",
      ok: false,
      detail: "change 1 was served before with another root",
    });
  });

  it("remembers every unlogged change, not only the first, and reports a later one withdrawn", async () => {
    const first = await serveUnlogged(0, unseen, [["1"], ["2"]]);
    const withdrawn = await serveUnlogged(21, first.state, [["1"]]);
    expect(withdrawn.findings).toContainEqual({
      check: "members withdrawn change",
      ok: false,
      detail: "change 2 was served, then withdrawn, and never logged",
    });
  });

  it("reports it a slot and the grace after first seeing it, though the site says each time it was just made", async () => {
    const first = await poll(0, unseen);
    expect(first.root.ok).toBe(true);
    const second = await poll(20, first.state);
    expect(second.root.ok).toBe(true);
    expect(await poll(21, second.state)).toMatchObject({
      root: { ok: false, detail: "change 1 is past its slot and not logged" },
    });
  });

  it("counts from the first sighting when the site hides the change for a poll and shows it again", async () => {
    const first = await poll(0, unseen);
    const hidden = await poll(10, first.state, undefined, 15, "hides");
    expect((await poll(20, hidden.state)).root.ok).toBe(true);
    expect(await poll(21, hidden.state)).toMatchObject({
      root: { ok: false, detail: "change 1 is past its slot and not logged" },
    });
  });

  it("reports a change the site showed once, then stopped showing and never logged, once its time is up", async () => {
    const first = await poll(0, unseen);
    const hidden = await poll(20, first.state, undefined, 15, "hides");
    expect(hidden.withdrawn).toBeUndefined();
    const late = await poll(21, hidden.state, undefined, 15, "hides");
    expect(late.withdrawn).toMatchObject({
      ok: false,
      detail: "change 1 was served, then withdrawn, and never logged",
    });
    // It keeps saying so on every later run, until the log holds the change.
    expect((await poll(600, late.state, undefined, 15, "hides")).withdrawn?.ok).toBe(false);
    expect((await poll(601, late.state, undefined, 15, "logs")).withdrawn).toBeUndefined();
  });

  it("times a change by the slot length it was made under, after the administrator shortened the slot", async () => {
    // Made in an hour-long slot that is still open; the site's slots are 15 minutes from now on.
    const first = await poll(0, unseen, undefined, 60, "shows", 15);
    expect(first.root.ok).toBe(true);
    expect((await poll(66, first.state, Math.floor(start / (60 * 60_000)), 60, "shows", 15)).root.ok).toBe(false);
  });

  it("forgets a change once it sees it logged", async () => {
    const first = await poll(0, unseen);
    const logged = await poll(10, first.state, undefined, 15, "logs");
    expect(logged.root).toMatchObject({ ok: true, detail: "1 changes replayed; latest root logged" });
    expect(logged.state.unlogged).toEqual({});
  });

  it("gives it no more time for a slot in the future or a slot claimed longer than a site can set", async () => {
    const future = Math.floor(start / (15 * 60_000)) + 1000;
    const first = await poll(0, unseen, future);
    expect((await poll(20, first.state, future)).root.ok).toBe(true);
    expect((await poll(21, first.state, future)).root.ok).toBe(false);
    // An hour is the longest slot a site can set: a claimed day counts as an hour.
    const long = await poll(0, unseen, undefined, 1440);
    expect((await poll(65, long.state, undefined, 1440)).root.ok).toBe(true);
    expect((await poll(66, long.state, undefined, 1440)).root.ok).toBe(false);
  });
});

describe("the keys a site announces and serves", () => {
  const now = new Date("2026-10-28T12:00:00.000Z");
  const window = {
    epochId: "2026-10-22",
    issueFrom: "2026-10-22T00:00:00.000Z",
    issueUntil: "2026-10-29T00:00:00.000Z",
    redeemUntil: "2026-11-01T00:00:00.000Z",
  };
  const purposes = ["ticket", "admission", "guest", "guest-withdrawal"];
  const served = {
    ...window,
    destroyed: false,
    keys: Object.fromEntries(purposes.map((purpose) => [purpose, toBase64Url(utf8(purpose))])),
  };
  /**
   * The epoch findings of a site whose log announces each purpose's key of the epoch issuing now, as `announce`
   * changes it (nothing for a key left out), and whose key list is `keys`.
   */
  const epochFindings = async (
    keys: unknown[],
    announce: (purpose: string, data: Record<string, unknown>) => Record<string, unknown> | undefined = (_, data) =>
      data,
  ) => {
    const entries: { seq: number; kind: string; petitionId: null; payload: string; entryHash: string }[] = [];
    let previousHash: Uint8Array = GENESIS_HASH;
    for (const purpose of purposes) {
      const data = announce(purpose, {
        ...window,
        publicKeyHash: toHex(await sha256(utf8(purpose))),
        ...(purpose === "ticket" && { protocol: { anonymityFloor: 5 } }),
      });
      if (!data) continue;
      const kind = `${purpose}-key`;
      const payload = canonicalize({ kind, petitionId: null, day: "2026-10-22", data });
      previousHash = await chainHash(LABELS.transparencyLog, previousHash, utf8(payload));
      entries.push({ seq: entries.length + 1, kind, petitionId: null, payload, entryHash: toHex(previousHash) });
    }
    const site: Record<string, unknown> = {
      "/api/transparency": { entries, next: null },
      "/api/tickets/keys": { keys },
      "/api/groups/members": { latest: null },
    };
    const fetcher = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      return path in site ? Response.json(site[path]) : new Response("missing", { status: 404 });
    }) as typeof fetch;
    const result = await runChecks(
      { site: "https://peticoes.test", now: () => now, fetcher },
      { transparencyHead: null, submissionHeads: {} },
    );
    return result.findings.filter((finding) => finding.check.startsWith("epoch") || finding.check.includes(" key "));
  };
  const failed = (findings: { check: string; ok: boolean }[]) =>
    findings.filter((finding) => !finding.ok).map((finding) => finding.check);

  it("passes an epoch announced whole and served as announced", async () => {
    expect(failed(await epochFindings([served]))).toEqual([]);
  });

  it("fails a site that serves no keys, or another window, for the epoch its log says is issuing now", async () => {
    expect(failed(await epochFindings([]))).toEqual(["epoch issuing now"]);
    expect(failed(await epochFindings([{ ...served, issueUntil: "2026-10-30T00:00:00.000Z" }]))).toEqual([
      "epoch issuing now",
    ]);
  });

  it("fails an announced epoch that is not whole, even when the site no longer serves it", async () => {
    const notWhole = [
      (purpose: string, data: Record<string, unknown>) => (purpose === "guest" ? undefined : data),
      (purpose: string, data: Record<string, unknown>) =>
        purpose === "admission" ? { ...data, redeemUntil: "2026-12-01T00:00:00.000Z" } : data,
      (purpose: string, data: Record<string, unknown>) =>
        purpose === "ticket" ? { ...data, protocol: { anonymityFloor: 1 } } : data,
    ];
    for (const announce of notWhole)
      expect(failed(await epochFindings([], announce))).toContain(`epoch ${window.epochId}`);
  });
});

describe("the monitor's evidence of a failure", () => {
  it("keeps one file for a check that fails run after run", async () => {
    const { createServer } = await import("node:http");
    const { execFile } = await import("node:child_process");
    const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
    // A site with empty logs and no built pages: every read answers, and the pages check fails.
    const empty = JSON.stringify({ entries: [], next: null, keys: [], latest: null });
    const site = createServer((_, response) => response.end(empty)).listen(0, "127.0.0.1");
    await new Promise((resolve) => site.once("listening", resolve));
    const folder = mkdtempSync(`${(await import("node:os")).tmpdir()}/monitor-`);
    try {
      const run = () =>
        new Promise<number | null>((resolve) =>
          execFile(
            process.execPath,
            [
              new URL("../src/monitor.ts", import.meta.url).pathname,
              "--site",
              `http://127.0.0.1:${(site.address() as { port: number }).port}`,
              "--state",
              `${folder}/state.json`,
            ],
            (error) => resolve(error ? (error.code as number) : 0),
          ),
        );
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(readdirSync(folder)).toHaveLength(1);
    } finally {
      site.close();
      rmSync(folder, { recursive: true });
    }
  });
});
