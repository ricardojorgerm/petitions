// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MODERATION_POLICY_VERSION } from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import {
  fromBase64Url,
  moderationBatchChallenge,
  moderationNoteHash,
  randomBytes,
  renewalChallenge,
  toBase64Url,
} from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, type Member, sessionCookie } from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("bulk decisions and lists added by a check module", () => {
  let h: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let admin: Member;
  let author: Member;
  const session = (member: Member) => sessionCookie(dependencies, member);
  const call = async (method: string, path: string, member: Member, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        cookie: session(member),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  const fresh = async (slug: string) => (await publish(h, author, { slug })).petitionId;
  const revision = async (id: string) => (await h.context.storage.getPetition(id))!.moderation.revision;
  const batch = async (
    action: string,
    category: string | null,
    items: { petitionId: string; expectedRevision: number }[],
    options: { nonce?: string; signedItems?: typeof items } = {},
  ) => {
    const nonce =
      options.nonce ??
      ((await call("POST", "/api/account/admin/moderation/batch/nonce", admin, {})).json.nonce as string);
    const challenge = await moderationBatchChallenge(
      action,
      {
        items: options.signedItems ?? items,
        category,
        policyVersion: MODERATION_POLICY_VERSION,
        noteHash: await moderationNoteHash(""),
      },
      fromBase64Url(nonce),
    );
    const response = await call("POST", "/api/account/admin/moderation/batch", admin, {
      action,
      category,
      items,
      note: "",
      nonce,
      assertion: h.fakeAssertion(admin.credentialId, challenge),
    });
    return { nonce, ...response };
  };

  beforeAll(async () => {
    h = await createHarness();
    admin = await registerMember(h);
    author = await registerMember(h);
    await h.context.storage.putAdministrator({ accountId: admin.accountId, setupPending: false, setupExpiresAt: null });
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    app = createApp({ ...dependencies, context: h.context });
  });
  afterAll(() => h?.close());

  it("applies one action to several petitions with one passkey prompt, each recorded on its own", async () => {
    const ids = [await fresh("bulk-a"), await fresh("bulk-b")];
    const items = await Promise.all(ids.map(async (id) => ({ petitionId: id, expectedRevision: await revision(id) })));
    const done = await batch("unpublish", "spam", items);
    expect(done.status).toBe(200);
    expect(done.json.results).toEqual(ids.map((id) => expect.objectContaining({ petitionId: id, ok: true })));
    for (const id of ids) {
      expect((await h.context.storage.getPetition(id))!.moderation.hidden).toBe(true);
      expect((await h.context.storage.listModerationActions(id)).at(-1)).toMatchObject({
        action: "unpublish",
        category: "spam",
        credentialId: admin.credentialId,
      });
    }
    // An exact retry after a lost answer gets the recorded results; nothing is applied twice.
    const retry = await batch("unpublish", "spam", items, { nonce: done.nonce });
    expect(retry.json.results).toEqual(ids.map(() => expect.objectContaining({ ok: true })));
    for (const id of ids) expect(await h.context.storage.listModerationActions(id)).toHaveLength(1);
  });

  it("answers an exact retry from the record, though its passkey answer no longer verifies", async () => {
    // A retry carries the first request's passkey answer, whose counter the authenticator has since moved past.
    const outdated = h.fakeAssertion(admin.credentialId, randomBytes(32));

    // An item refused the first time was not recorded, and a replay says so.
    const kept = await fresh("retry-batch-a");
    const stale = await fresh("retry-batch-b");
    const items = [
      { petitionId: kept, expectedRevision: await revision(kept) },
      { petitionId: stale, expectedRevision: (await revision(stale)) + 5 },
    ];
    const done = await batch("block", "spam", items);
    expect(done.json.results).toEqual([
      expect.objectContaining({ petitionId: kept, ok: true }),
      { petitionId: stale, ok: false, error: "moderation-stale" },
    ]);
    const replay = await call("POST", "/api/account/admin/moderation/batch", admin, {
      action: "block",
      category: "spam",
      items,
      note: "",
      nonce: done.nonce,
      assertion: outdated,
    });
    expect(replay.json.results).toEqual([
      expect.objectContaining({ petitionId: kept, ok: true }),
      { petitionId: stale, ok: false, error: "not-recorded" },
    ]);
  });

  it("refuses a batch whose nonce the site did not issue", async () => {
    const id = await fresh("unknown-nonce");
    const refused = await batch("unpublish", "spam", [{ petitionId: id, expectedRevision: await revision(id) }], {
      nonce: toBase64Url(randomBytes(32)),
    });
    expect(refused).toMatchObject({ status: 400, json: { error: "challenge-invalid" } });
    expect((await h.context.storage.getPetition(id))!.moderation.hidden).toBe(false);
  });

  it("decides no further petition of a batch once its passkey is removed", async () => {
    const ids = [await fresh("bulk-removed-a"), await fresh("bulk-removed-b")];
    const items = await Promise.all(ids.map(async (id) => ({ petitionId: id, expectedRevision: await revision(id) })));
    const credential = (await h.context.storage.getCredential(admin.credentialId))!;
    const storage = h.context.storage;
    const transaction = storage.transaction.bind(storage);
    // Removed on another device once the first petition is decided.
    const decided = vi.spyOn(storage, "transaction").mockImplementation(async (work) => {
      const result = await transaction(work);
      if ((await storage.getPetition(ids[0]!))!.moderation.removedOn)
        await storage.deleteCredential(admin.credentialId);
      return result;
    });
    try {
      const done = await batch("remove", "spam", items);
      expect(done.json.results).toEqual([
        expect.objectContaining({ petitionId: ids[0], ok: true }),
        { petitionId: ids[1], ok: false, error: "challenge-invalid" },
      ]);
      expect((await h.context.storage.getPetition(ids[1]!))!.moderation.removedOn).toBeNull();
    } finally {
      decided.mockRestore();
      await h.context.storage.insertCredential(credential);
    }
  });

  it("refuses a list other than the one signed and duplicates; a stale item does not stop the rest", async () => {
    const id = await fresh("bulk-c");
    const other = await fresh("bulk-d");
    const items = [{ petitionId: id, expectedRevision: await revision(id) }];
    const swapped = await batch("block", "spam", items, {
      signedItems: [{ petitionId: other, expectedRevision: await revision(other) }],
    });
    expect(swapped.json.error).toBe("assertion-invalid");
    expect((await batch("block", "spam", [...items, ...items])).json.error).toBe("request-invalid");
    const mixed = await batch("block", "spam", [
      { petitionId: id, expectedRevision: (await revision(id)) + 5 },
      { petitionId: other, expectedRevision: await revision(other) },
    ]);
    expect(mixed.json.results).toEqual([
      { petitionId: id, ok: false, error: "moderation-stale" },
      expect.objectContaining({ petitionId: other, ok: true }),
    ]);
  });

  it("shows no automated sections or lists without a check module", async () => {
    const queue = (await call("GET", "/api/account/admin/queue", admin)).json;
    expect(queue).not.toHaveProperty("automated");
    expect(queue.lists).toEqual([]);
    expect(
      (await call("POST", "/api/account/admin/lists/flagged/dismiss", admin, { petitionIds: [crypto.randomUUID()] }))
        .status,
    ).toBe(400);
  });

  it("adds a module's lists in the administrator's language, with petition details, and passes dismissals", async () => {
    const id = await fresh("bulk-flagged");
    const lists = vi.fn(async (locale: string) => [
      {
        id: "flagged",
        title: locale === "en" ? "Flagged" : "Assinaladas",
        help: "",
        items: [{ petitionId: id, note: "hate 41%" }, { petitionId: crypto.randomUUID() }],
      },
    ]);
    const dismiss = vi.fn(async () => {});
    dependencies.moderationChecks = {
      signals: async () => [],
      status: async () => ({ label: "checks", healthy: true, lastRun: null, hiddenToday: 0 }),
      lists,
      dismiss,
    };
    app = createApp({ ...dependencies, context: h.context });
    const queue = (await call("GET", "/api/account/admin/queue?lang=en", admin)).json;
    expect(queue.automated).toEqual([]);
    expect(lists).toHaveBeenCalledWith("en");
    // A language the site does not have never reaches the module.
    await call("GET", "/api/account/admin/queue?lang=xx", admin);
    expect(lists).toHaveBeenLastCalledWith(h.context.config.site.defaultLocale);
    expect(queue.lists).toEqual([
      expect.objectContaining({
        id: "flagged",
        title: "Flagged",
        dismissible: true,
        // An id the site does not know is dropped.
        items: [
          expect.objectContaining({ id, slug: "bulk-flagged", note: "hate 41%", moderation: expect.any(Object) }),
        ],
      }),
    ]);
    expect((await call("POST", "/api/account/admin/lists/flagged/dismiss", admin, { petitionIds: [id] })).status).toBe(
      200,
    );
    expect(dismiss).toHaveBeenCalledWith("flagged", [id]);
    const forbidden = await app.request("/api/account/admin/lists/flagged/dismiss", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: session(author), "content-type": "application/json" },
      body: JSON.stringify({ petitionIds: [id] }),
    });
    expect(forbidden.status).toBe(403);
    delete dependencies.moderationChecks;
  });

  it("pages module lists and recent publications, 25 rows at a time", async () => {
    const ids = [await fresh("paged-first"), ...Array.from({ length: 29 }, () => crypto.randomUUID())];
    dependencies.moderationChecks = {
      signals: async () => [],
      status: async () => ({ label: "checks", healthy: true, lastRun: null, hiddenToday: 0 }),
      lists: async () => [{ id: "long", title: "Long", help: "", items: ids.map((petitionId) => ({ petitionId })) }],
    };
    app = createApp({ ...dependencies, context: h.context });
    const [first] = (await call("GET", "/api/account/admin/queue", admin)).json.lists as {
      page: number;
      more: boolean;
      total: number;
      items: { slug: string }[];
    }[];
    expect(first).toMatchObject({ page: 0, more: true, total: 30, items: [{ slug: "paged-first" }] });
    const second = (await call("GET", "/api/account/admin/lists/long?page=1", admin)).json.list;
    expect(second).toMatchObject({ page: 1, more: false, total: 30 });
    expect((await call("GET", "/api/account/admin/lists/missing", admin)).status).toBe(404);
    delete dependencies.moderationChecks;
    app = createApp({ ...dependencies, context: h.context });
    const recent = (await call("GET", "/api/account/admin/recent?days=7&page=0", admin)).json;
    expect(recent).toMatchObject({ page: 0, more: false });
    expect((recent.petitions as unknown[]).length).toBeGreaterThan(0);
    expect((await call("GET", "/api/account/admin/recent?days=7&page=1", admin)).json.petitions).toEqual([]);
  });

  it("starts a renewal on a good passkey answer, and keeps no record for an exact retry", async () => {
    const nonce = (await call("POST", "/api/account/admin/renewal/nonce", admin, {})).json.nonce as string;
    const challenge = await renewalChallenge(
      { family: "members", overlapDays: 30, closeAtSize: null },
      fromBase64Url(nonce),
    );
    const renew = () =>
      call("POST", "/api/account/admin/renewal", admin, {
        overlapDays: 30,
        closeAtSize: null,
        nonce,
        assertion: h.fakeAssertion(admin.credentialId, challenge),
      });
    expect((await renew()).status).toBe(200);
    expect((await renew()).json).toMatchObject({ error: "challenge-invalid" });
  });
});
