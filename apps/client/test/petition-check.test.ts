// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalize,
  chainHash,
  computeVersionHash,
  fromHex,
  GENESIS_HASH,
  LABELS,
  toBase64Url,
  toHex,
  utf8,
} from "@petitions/crypto";

vi.mock("../src/lib/site/signing-worker-client.ts", () => ({ verifyEvidenceInWorker: async () => true }));
// The device's index persists between visits, as IndexedDB does in a browser.
const store = new Map<string, unknown>();
vi.mock("../src/lib/site/device-store.ts", async () => (await import("./device-memory.ts")).memoryDeviceStore(store));

const { fetchTransport, useTransport } = await import("../src/lib/site/api.ts");
/** The paths read with this browser's cookies. */
const identified: string[] = [];
const { PublicationNotLogged, verifyPublishedPetition } = await import("../src/lib/signing/petition-check.ts");

interface Entry {
  seq: number;
  kind: string;
  petitionId: string | null;
  payload: string;
  entryHash: string;
}

describe("publication trust anchors", () => {
  const site = { origin: "https://peticoes.test", rpId: "peticoes.test" };
  /** The browser's localStorage: its keys are its own properties, as a Storage's are. */
  let kept: Record<string, string>;
  /** The deployment's transparency log, which `serve` appends to. */
  let log: Entry[];
  let served: { document: string; versionHash: string; evidence: unknown };
  beforeEach(() => {
    store.clear();
    log = [];
    kept = Object.create({
      getItem: (key: string) => kept[key] ?? null,
      setItem: (key: string, value: string) => void (kept[key] = value),
      removeItem: (key: string) => void Reflect.deleteProperty(kept, key),
    }) as Record<string, string>;
    vi.stubGlobal("localStorage", kept);
    vi.stubGlobal("location", { origin: site.origin, hash: "" });
    identified.length = 0;
    useTransport({
      async request(path, init) {
        if (!init.anonymous) identified.push(path);
        if (path.startsWith("/api/transparency")) {
          // Fixed pages of two entries.
          const page = Number(new URL(path, "https://x").searchParams.get("page"));
          const entries = log.slice(page * 2, page * 2 + 2);
          return { page, pageSize: 2, entries, next: log.length > page * 2 + 2 ? page + 1 : null };
        }
        return { petitionId: "petition", ...served, publishEvidence: served.evidence };
      },
    });
  });
  afterEach(() => {
    useTransport(fetchTransport);
    vi.unstubAllGlobals();
  });

  async function append(body: Record<string, unknown>, kind = String(body["kind"])): Promise<void> {
    const { kind: chained, petitionId = null, ...data } = body;
    const payload = canonicalize({ kind: chained, petitionId, day: "2026-10-26", data });
    const previous = log.length ? fromHex(log.at(-1)!.entryHash) : GENESIS_HASH;
    log.push({
      seq: log.length + 1,
      kind,
      petitionId: typeof body["petitionId"] === "string" ? body["petitionId"] : null,
      payload,
      entryHash: toHex(await chainHash(LABELS.transparencyLog, previous, utf8(payload))),
    });
  }

  /** Serves a petition at the slug "petition"; `logged` appends its publication to the log. */
  async function serve(title: string, options: { logged?: boolean; badMetadata?: boolean } = {}) {
    const document = {
      petitionId: "petition",
      title,
      author: { credentialPublicKey: toBase64Url(new Uint8Array(32)) },
      undertaking: { textHash: "00".repeat(32) },
      petitionPublicKey: toBase64Url(new Uint8Array(32)),
    };
    const versionHash = toHex(await computeVersionHash(document));
    const evidence = {
      assertion: { authenticatorData: "", clientDataJSON: "", signature: "" },
      undertakingHash: document.undertaking.textHash,
      authorCiphertextHash: "11".repeat(32),
      authorStatementHash: "22".repeat(32),
    };
    if (options.logged ?? true)
      await append(
        {
          kind: "publish",
          petitionId: "petition",
          versionHash,
          credentialPublicKey: document.author.credentialPublicKey,
          ...evidence,
        },
        options.badMetadata ? "change" : "publish",
      );
    served = { document: JSON.stringify(document), versionHash, evidence };
    return versionHash;
  }

  /** What a deployment reset or re-seed does: a new log, from its first entry. */
  async function resetDeployment(): Promise<void> {
    log = [];
    await append({ kind: "group-root", groupId: "members", batchNo: 1, nonce: crypto.randomUUID() });
  }

  it("verifies whatever address the site is served from: the evidence records its own origin", async () => {
    await serve("Original");
    vi.stubGlobal("location", { origin: "https://replacement.test", hash: "" });
    expect(await verifyPublishedPetition("petition")).toBeDefined();
    // Every read the check makes is anonymous: no cookie goes with the document or the log.
    expect(identified).toEqual([]);
  });
  it("requires log inclusion even for a valid self-consistent document signature", async () => {
    await serve("Original", { logged: false });
    // Not verified: the page says the petition is not in the public log yet.
    await expect(verifyPublishedPetition("petition")).rejects.toBeInstanceOf(PublicationNotLogged);
  });
  it("keeps no record in localStorage of the petition it checked", async () => {
    await serve("Original");
    expect(await verifyPublishedPetition("petition")).toBeDefined();
    expect(Object.keys(kept)).toEqual([]);
  });
  it("honors an independently supplied version-pinned signing link on first visit", async () => {
    const original = await serve("Original", { logged: false });
    vi.stubGlobal("location", { origin: site.origin, hash: `#v=${original}` });
    await serve("Replacement");
    expect(await verifyPublishedPetition("petition")).toBeUndefined();
  });
  it("rejects classification fields that differ from the chained payload", async () => {
    await serve("Original", { badMetadata: true });
    // A log whose entry contradicts its authenticated kind does not verify: a failure, not "wait".
    expect(await verifyPublishedPetition("petition")).toBeUndefined();
  });
  it("refuses a publication the log has with other fields, or twice: a contradiction, not something to wait for", async () => {
    await serve("Original");
    served = { ...served, evidence: { ...(served.evidence as object), authorStatementHash: "33".repeat(32) } };
    expect(await verifyPublishedPetition("petition")).toBeUndefined();
    store.clear();
    log = [];
    await serve("Original");
    await serve("Original");
    expect(await verifyPublishedPetition("petition")).toBeUndefined();
  });
  it("rejects retrieval payloads that repurpose their authenticated kind", async () => {
    await serve("Original");
    await append(
      { kind: "full", petitionId: "petition", exportNo: 1, submissionCount: 1, noticeCount: 0 },
      "retrieval",
    );
    expect(await verifyPublishedPetition("petition")).toBeUndefined();
  });

  describe("after the deployment starts a new log", () => {
    it("verifies a new petition at a reused slug, even when the new log is shorter", async () => {
      await resetDeployment();
      await append({ kind: "group-root", groupId: "members", batchNo: 2 });
      await append({ kind: "group-root", groupId: "members", batchNo: 3 });
      await serve("Before the reset");
      expect(await verifyPublishedPetition("petition")).toBeDefined();
      await resetDeployment();
      await serve("After the reset");
      expect(await verifyPublishedPetition("petition")).toBeDefined();
    });
    it("still refuses a log rolled back within one chain", async () => {
      await serve("Original");
      await append({ kind: "group-root", groupId: "members", batchNo: 1 });
      await append({ kind: "group-root", groupId: "members", batchNo: 2 });
      expect(await verifyPublishedPetition("petition")).toBeDefined();
      log = log.slice(0, 2);
      expect(await verifyPublishedPetition("petition")).toBeUndefined();
      // A rewritten tail with the same first entry is the same log, rewritten: refused too.
      log = log.slice(0, 1);
      await append({ kind: "group-root", groupId: "members", batchNo: 9 });
      await append({ kind: "group-root", groupId: "members", batchNo: 10 });
      expect(await verifyPublishedPetition("petition")).toBeUndefined();
    });
  });
});
