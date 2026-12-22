// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeGoals, publishPetition, requestGoalsNonce, requestLifecycleNonce } from "@petitions/core";
import { fromBase64Url, lifecycleChallenge, randomBytes, toBase64Url } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  preparePublish,
  publish,
  registerMember,
  sessionCookie,
  type Member,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("an author's signed actions", () => {
  let h: TestHarness;
  let author: Member;
  let other: Member;
  let app: ReturnType<typeof createApp>;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  const call = (member: Member, method: string, path: string, body?: unknown) =>
    app.request(`/api/author${path}`, {
      method,
      headers: {
        origin: h.context.config.site.origin,
        cookie: sessionCookie(dependencies, member),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** A passkey answer the test verifier accepts, from a passkey the account no longer holds. */
  const removePasskey = (member: Member) => h.context.storage.deleteCredential(member.credentialId);

  beforeAll(async () => {
    h = await createHarness();
    author = await registerMember(h);
    other = await registerMember(h);
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      clock: h.clock,
      mailer: createCaptureMailer(),
      serverSecret: randomBytes(32),
    });
    app = createApp({ ...dependencies, context: h.context });
  });
  afterAll(async () => h?.close());

  it("answers someone else's petition on every author route exactly as one that does not exist", async () => {
    const p = await publish(h, author, { slug: "not-yours" });
    const signed = {
      nonce: toBase64Url(randomBytes(32)),
      assertion: h.fakeAssertion(other.credentialId, randomBytes(32)),
    };
    const routes: [string, string, unknown?][] = [
      ["GET", "moderation"],
      ["GET", "author"],
      ["POST", "review-request", { message: "Please look again." }],
      ["POST", "updates/nonce"],
      ["POST", "updates", { action: { kind: "remove-update", seq: 1 }, ...signed }],
      ["POST", "goals/nonce"],
      ["POST", "goals", { goals: { milestones: [10] }, ...signed }],
      ["POST", "lifecycle/nonce"],
      ["POST", "lifecycle", { transition: { kind: "close" }, ...signed }],
      ["POST", "reviewed-count", { count: 1, ...signed }],
      ["POST", "export/prepare"],
      ["POST", "export", { kind: "full", exportNo: 1, ...signed }],
    ];
    for (const [method, path, body] of routes) {
      const foreign = await call(other, method, `/petitions/${p.petitionId}/${path}`, body);
      const missing = await call(other, method, `/petitions/${crypto.randomUUID()}/${path}`, body);
      expect([foreign.status, await foreign.text()], path).toEqual([missing.status, await missing.text()]);
      expect(foreign.status, path).toBe(404);
    }
  });

  it("refuses an action signed with the author's passkey from another account's session", async () => {
    const p = await publish(h, author, { slug: "other-session" });
    const nonce = await requestLifecycleNonce(h.context, p.petitionId);
    const transition = { kind: "close" } as const;
    const assertion = h.fakeAssertion(
      author.credentialId,
      await lifecycleChallenge(p.petitionId, "close", transition, nonce),
    );
    const response = await call(other, "POST", `/petitions/${p.petitionId}/lifecycle`, {
      transition,
      nonce: toBase64Url(nonce),
      assertion,
    });
    expect(response.status).toBe(404);
    expect((await h.context.storage.getPetition(p.petitionId))?.state).toBe("open");
  });

  it("refuses to publish from one account's session with another account's passkey", async () => {
    const prepared = await preparePublish(h, author, { slug: "published-by-other" });
    const { request } = prepared;
    const response = await call(other, "POST", "/petitions", {
      ...request,
      authorCiphertext: toBase64Url(request.authorCiphertext),
      authorStatement: toBase64Url(request.authorStatement),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await h.context.storage.getPetition(prepared.petition.petitionId)).toBeUndefined();
    // The author's own session publishes the same request.
    const own = await call(author, "POST", "/petitions", {
      ...request,
      authorCiphertext: toBase64Url(request.authorCiphertext),
      authorStatement: toBase64Url(request.authorStatement),
    });
    expect(own.status).toBe(200);
  });

  it("refuses an action whose passkey was removed after its answer verified", async () => {
    const owner = await registerMember(h);
    const p = await publish(h, owner, { slug: "passkey-removed" });
    const goals = { milestones: [5, 50] };
    const nonce = await requestGoalsNonce(h.context, p.petitionId);
    const assertion = h.fakeAssertion(
      owner.credentialId,
      await lifecycleChallenge(p.petitionId, "goals", goals, nonce),
    );
    await removePasskey(owner);
    expect(await changeGoals(h.context, p.petitionId, goals, nonce, assertion)).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
    expect((await h.context.storage.getPetition(p.petitionId))?.goals).not.toEqual(goals);
  });

  it("refuses a publication whose passkey was removed after its answer verified", async () => {
    const owner = await registerMember(h);
    const prepared = await preparePublish(h, owner, { slug: "publish-passkey-removed" });
    await removePasskey(owner);
    expect(await publishPetition(h.context, prepared.request)).toEqual({ ok: false, error: "assertion-invalid" });
    expect(await h.context.storage.getPetition(prepared.petition.petitionId)).toBeUndefined();
  });

  it("still lets the author act from their own session", async () => {
    const p = await publish(h, author, { slug: "own-session" });
    const { nonce } = (await (await call(author, "POST", `/petitions/${p.petitionId}/lifecycle/nonce`)).json()) as {
      nonce: string;
    };
    const transition = { kind: "close" } as const;
    const response = await call(author, "POST", `/petitions/${p.petitionId}/lifecycle`, {
      transition,
      nonce,
      assertion: h.fakeAssertion(
        author.credentialId,
        await lifecycleChallenge(p.petitionId, "close", transition, fromBase64Url(nonce)),
      ),
    });
    expect(response.status).toBe(200);
  });
});
