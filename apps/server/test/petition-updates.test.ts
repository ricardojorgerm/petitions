// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changePetitionUpdate,
  requestPetitionUpdateNonce,
  publicUpdates,
  type UpdateAction,
  type PetitionUpdate,
} from "@petitions/core";
import { lifecycleChallenge, randomBytes } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  removePetition,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const statement = (title = "A response from the council"): PetitionUpdate => ({
  type: "response",
  title,
  body: "The council has agreed to review our request.",
  outcome: null,
  evidenceUrl: "https://example.org/response",
});
describe("signed public petition updates", () => {
  let h: TestHarness;
  let author: Member;
  let other: Member;
  let admin: Member;
  let p: PublishedPetition;
  let app: ReturnType<typeof createApp>;
  const send = async (member: Member, action: UpdateAction, petitionId = p.petitionId) => {
    const nonce = await requestPetitionUpdateNonce(h.context, petitionId);
    const challenge = await lifecycleChallenge(petitionId, "petition-update", action, nonce);
    return changePetitionUpdate(h.context, petitionId, action, nonce, h.fakeAssertion(member.credentialId, challenge));
  };
  beforeAll(async () => {
    h = await createHarness();
    author = await registerMember(h);
    other = await registerMember(h);
    admin = await registerMember(h);
    await h.database
      .sql`insert into administrator(singleton,account_id,setup_pending) values(true,${admin.accountId},false)`;
    p = await publish(h, author, { slug: "author-updates" });
    app = createApp(
      await buildDependencies({
        config: h.context.config,
        region: portugal,
        storage: h.context.storage,
        clock: h.clock,
        mailer: createCaptureMailer(),
        serverSecret: randomBytes(32),
      }),
    );
  });
  afterAll(async () => h?.close());

  it("binds the assertion to the entire statement and refuses nonce replay", async () => {
    const action: UpdateAction = { kind: "publish-update", update: statement() };
    const nonce = await requestPetitionUpdateNonce(h.context, p.petitionId);
    const challenge = await lifecycleChallenge(p.petitionId, "petition-update", action, nonce);
    const assertion = h.fakeAssertion(author.credentialId, challenge);
    expect(
      await changePetitionUpdate(
        h.context,
        p.petitionId,
        { ...action, update: statement("Tampered") },
        nonce,
        assertion,
      ),
    ).toEqual({ ok: false, error: "assertion-invalid" });
    expect((await changePetitionUpdate(h.context, p.petitionId, action, nonce, assertion)).ok).toBe(true);
    expect(await changePetitionUpdate(h.context, p.petitionId, action, nonce, assertion)).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
  });
  it("refuses control characters and lone surrogates in a statement, and keeps the body's line breaks", async () => {
    for (const update of [
      statement("A response\u0000"),
      statement("Two\nlines"),
      { ...statement(), body: "A bell \u0007" },
      { ...statement(), evidenceUrl: "https://example.org/a\tb" },
    ])
      expect(await send(author, { kind: "publish-update", update })).toEqual({ ok: false, error: "request-invalid" });
    // Half a surrogate pair cannot even be signed: refused before the challenge is worked out.
    const half: UpdateAction = { kind: "publish-update", update: statement("Half \ud83d a pair") };
    expect(await changePetitionUpdate(h.context, p.petitionId, half, randomBytes(32), {})).toEqual({
      ok: false,
      error: "request-invalid",
    });
    const update = { ...statement("Em português: ação 🎉"), body: "First line\n\tsecond line" };
    const { petitionId } = await publish(h, author, { slug: "statement-text" });
    expect(await send(author, { kind: "publish-update", update }, petitionId)).toEqual({ ok: true, value: undefined });
  });
  it("preserves the nonce on a refused write and consumes it on success", async () => {
    const { petitionId } = await publish(h, author, { slug: "retry-author-update" });
    const action: UpdateAction = { kind: "publish-update", update: statement() };
    const nonce = await requestPetitionUpdateNonce(h.context, petitionId);
    const challenge = await lifecycleChallenge(petitionId, "petition-update", action, nonce);
    const assertion = h.fakeAssertion(author.credentialId, challenge);
    const submit = () => changePetitionUpdate(h.context, petitionId, action, nonce, assertion);

    await h.database.sql`update petitions set moderation_hidden=true where id=${petitionId}`;
    expect(await submit()).toEqual({ ok: false, error: "transition-not-allowed" });
    expect(await submit()).toEqual({ ok: false, error: "transition-not-allowed" });
    await h.database.sql`update petitions set moderation_hidden=false where id=${petitionId}`;
    expect(await submit()).toEqual({ ok: true, value: undefined });
    expect(await submit()).toEqual({ ok: false, error: "challenge-invalid" });
  });
  it("does not mutate the signed petition or publish queued anonymous activity", async () => {
    const before = await h.context.storage.getPetitionVersion(p.petitionId);
    const count = await h.context.storage.countLoggedSubmissions(p.petitionId);
    await h.context.storage.queueSubmissionsLog({
      petitionId: p.petitionId,
      ciphertextHash: randomBytes(32),
      slotNo: 999999999,
      slotMinutes: 15,
      day: "2026-10-25",
    });
    expect(
      (
        await send(author, {
          kind: "publish-update",
          update: { ...statement("Our request was partly achieved"), type: "outcome", outcome: "partial" },
        })
      ).ok,
    ).toBe(true);
    expect(await h.context.storage.getPetitionVersion(p.petitionId)).toEqual(before);
    expect(await h.context.storage.countLoggedSubmissions(p.petitionId)).toBe(count);
    const queued = await h.database
      .sql`select payload from transparency_queue where petition_id=${p.petitionId} and kind='change'`;
    expect(queued.length).toBeGreaterThan(0);
    expect(JSON.stringify(queued)).not.toContain("The council has agreed");
    expect(JSON.stringify(queued)).not.toContain("example.org/response");
    expect(JSON.stringify(queued)).toContain("contentHash");
    expect(publicUpdates(await h.context.storage.listPetitionChanges(p.petitionId))).toHaveLength(2);
  });
  it("escapes public statements, labels claims and offers anchored local sharing", async () => {
    expect(
      (await send(author, { kind: "publish-update", update: statement('<img src=x onerror="alert(1)">') })).ok,
    ).toBe(true);
    const body = await (await app.request("/author-updates?lang=en")).text();
    expect(body).toContain("Reported by the author");
    expect(body).toContain("&lt;img");
    expect(body).not.toContain("<img src=x");
    expect(body).toContain('rel="nofollow noopener noreferrer"');
    expect(body).toContain('class="older-updates"');
    expect(body).not.toContain('class="petition-timeline"');
    expect(body).toContain('data-update-fragment="update-');
  });
  it("rejects other accounts, administrator publishing and unsafe evidence links", async () => {
    expect(await send(other, { kind: "publish-update", update: statement() })).toEqual({
      ok: false,
      error: "not-author",
    });
    expect(await send(admin, { kind: "publish-update", update: statement() })).toEqual({
      ok: false,
      error: "not-author",
    });
    expect(
      await send(author, { kind: "publish-update", update: { ...statement(), evidenceUrl: "javascript:alert(1)" } }),
    ).toEqual({ ok: false, error: "request-invalid" });
    expect(
      await send(author, { kind: "publish-update", update: { ...statement(), type: "outcome", outcome: null } }),
    ).toEqual({ ok: false, error: "request-invalid" });
  });
  it("lets the author or active moderator redact an update immediately", async () => {
    const rows = publicUpdates(await h.context.storage.listPetitionChanges(p.petitionId));
    const target = rows[0]!;
    expect(await send(other, { kind: "remove-update", seq: target.seq })).toEqual({ ok: false, error: "not-author" });
    expect((await send(admin, { kind: "remove-update", seq: target.seq })).ok).toBe(true);
    const history = await h.context.storage.listPetitionChanges(p.petitionId);
    expect(JSON.parse(history.find((row) => row.seq === target.seq)!.content)).toEqual({ redacted: true });
    expect(await (await app.request("/author-updates?lang=en")).text()).not.toContain("&lt;img");
    expect((await send(author, { kind: "remove-update", seq: rows[1]!.seq })).ok).toBe(true);
    expect(publicUpdates(await h.context.storage.listPetitionChanges(p.petitionId))).toHaveLength(1);
  });
  it("erases statement copies when a petition is removed", async () => {
    const removed = await publish(h, author, { slug: "removed-updates" });
    expect(
      (
        await send(
          author,
          { kind: "publish-update", update: statement("A private-text removal fixture") },
          removed.petitionId,
        )
      ).ok,
    ).toBe(true);
    // The petition's text, search index included.
    const copy = () =>
      h.database.sql`select title, search::text as search from petitions where id=${removed.petitionId}`;
    expect((await copy())[0]!.search).not.toBe("");
    const result = await removePetition(h, removed, admin, {
      category: "personal-data",
      note: "Remove public content",
    });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(await h.context.storage.listPetitionChanges(removed.petitionId))).not.toContain(
      "private-text removal fixture",
    );
    expect(await copy()).toEqual([{ title: "", search: "" }]);
  });
  it("blocks publishing while hidden or removed and applies the petition visibility rule", async () => {
    await h.database.sql`update petitions set moderation_hidden=true where id=${p.petitionId}`;
    expect(await send(author, { kind: "publish-update", update: statement() })).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
    const page = await app.request("/author-updates?lang=en");
    expect(page.status).toBe(404);
    expect(await page.text()).not.toContain("The council has agreed");
    await h.database.sql`update petitions set removed_on='2026-10-25' where id=${p.petitionId}`;
    expect(await send(author, { kind: "publish-update", update: statement() })).toEqual({
      ok: false,
      error: "transition-not-allowed",
    });
    expect((await app.request("/author-updates")).status).toBe(410);
  });
});
