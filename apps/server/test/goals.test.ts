// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  changeGoals,
  changePetitionUpdate,
  MAX_CHANGES_PER_DAY,
  publishReviewedCount,
  requestGoalsNonce,
  requestLifecycleNonce,
  requestPetitionUpdateNonce,
  today,
  type Goals,
} from "@petitions/core";
import { fromBase64Url, lifecycleChallenge, randomBytes, reviewedCountChallenge } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  type Member,
  type PublishedPetition,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("author colour and goals after publication", () => {
  let h: TestHarness;
  let author: Member;
  let other: Member;
  let p: PublishedPetition;
  let app: ReturnType<typeof createApp>;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  const change = async (member: Member, goals: Goals) => {
    const nonce = await requestGoalsNonce(h.context, p.petitionId);
    const challenge = await lifecycleChallenge(p.petitionId, "goals", goals, nonce);
    return changeGoals(h.context, p.petitionId, goals, nonce, h.fakeAssertion(member.credentialId, challenge));
  };
  beforeAll(async () => {
    h = await createHarness();
    author = await registerMember(h);
    other = await registerMember(h);
    p = await publish(h, author, { slug: "author-goals" });
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      clock: h.clock,
      mailer: createCaptureMailer(),
      serverSecret: randomBytes(32),
    });
    // The site takes the test passkeys' assertions, as the harness does.
    dependencies.context.assertions = h.context.assertions;
    app = createApp(dependencies);
  });
  afterAll(async () => h?.close());

  it("does not record unchanged goals", async () => {
    expect((await change(author, { milestones: [100, 1000] })).ok).toBe(true);
    expect((await h.context.storage.listPetitionChanges(p.petitionId)).map((row) => row.kind)).not.toContain(
      "goals-changed",
    );
    expect(await (await app.request("/author-goals")).text()).not.toContain("data-petition-theme");
  });

  it("keeps the author tools off the public page and serves them as public markup on request", async () => {
    const page = await (await app.request("/author-goals")).text();
    // The tools come in the page's language: their request carries no cookie to say it.
    expect(page).toContain(`data-tools="/autor/${p.petitionId}/ferramentas?lang=pt-PT"`);
    expect(page).not.toContain("author-tool-theme");
    const tools = (await (await app.request(`/autor/${p.petitionId}/ferramentas?lang=en`)).json()) as {
      html: string;
      messages: Record<string, string>;
    };
    expect(tools.html).toContain('id="author-tool-goals"');
    expect(tools.html).not.toContain("author-tool-theme");
    expect(tools.messages["authorTools.saved"]).toBeTruthy();
    expect((await app.request(`/autor/${crypto.randomUUID()}/ferramentas`)).status).toBe(404);
  });

  it("records goal changes in the public history", async () => {
    expect((await change(author, { milestones: [50, 500] })).ok).toBe(true);
    const history = await h.context.storage.listPetitionChanges(p.petitionId);
    expect(history.at(-1)).toMatchObject({ kind: "goals-changed", content: JSON.stringify({ milestones: [50, 500] }) });
    expect((await h.context.storage.getPetition(p.petitionId))!.goals.milestones).toEqual([50, 500]);
  });

  it("takes 50 goal changes, reported counts and updates a day each, says which is full, and starts again the next day", async () => {
    const full = await publish(h, author, { slug: "full-history" });
    // One short of today's most of each kind, after a fuller yesterday.
    const day = today(h.context);
    for (const kind of ["goals-changed", "reviewed-count", "petition-update"])
      for (const [on, rows] of [
        [addDays(day, -1), MAX_CHANGES_PER_DAY + 10],
        [day, MAX_CHANGES_PER_DAY - 1],
      ] as const)
        await h.database.sql`insert into petition_changes (petition_id, seq, day, kind, content, evidence)
          select ${full.petitionId}, (select max(seq) from petition_changes where petition_id = ${full.petitionId}) + n,
            ${on}, ${kind}, '{}', '{}' from generate_series(1, ${rows}::int) n`;
    const refused = { ok: false, error: "changes-full" };
    const changeTo = async (goals: Goals) => {
      const nonce = await requestGoalsNonce(h.context, full.petitionId);
      const challenge = await lifecycleChallenge(full.petitionId, "goals", goals, nonce);
      return changeGoals(h.context, full.petitionId, goals, nonce, h.fakeAssertion(author.credentialId, challenge));
    };
    const report = async (count: number) => {
      const nonce = await requestLifecycleNonce(h.context, full.petitionId);
      const challenge = await reviewedCountChallenge(full.petitionId, full.versionHash, { count }, nonce);
      const assertion = h.fakeAssertion(author.credentialId, challenge);
      return publishReviewedCount(h.context, full.petitionId, { count }, nonce, assertion);
    };
    const update = {
      kind: "publish-update",
      update: { type: "progress", title: "News", body: "Text.", outcome: null, evidenceUrl: "" },
    } as const;
    const publishUpdate = async () => {
      const nonce = await requestPetitionUpdateNonce(h.context, full.petitionId);
      const challenge = await lifecycleChallenge(full.petitionId, "petition-update", update, nonce);
      const assertion = h.fakeAssertion(author.credentialId, challenge);
      return changePetitionUpdate(h.context, full.petitionId, update, nonce, assertion);
    };
    // The fiftieth of each kind today is taken, whatever the other kinds hold; the next is refused.
    expect((await changeTo({ milestones: [6, 60] })).ok).toBe(true);
    const { goals } = (await h.context.storage.getPetition(full.petitionId))!;
    expect(await changeTo({ milestones: [7, 70] })).toEqual(refused);
    // Goals sent again as they are record nothing, so they are still accepted.
    expect((await changeTo({ milestones: [...goals.milestones] })).ok).toBe(true);
    expect((await h.context.storage.getPetition(full.petitionId))!.goals).toEqual(goals);
    expect((await report(3)).ok).toBe(true);
    expect(await report(4)).toEqual(refused);
    expect((await h.context.storage.getPetition(full.petitionId))!.reviewedCount).toMatchObject({ count: 3 });
    expect((await publishUpdate()).ok).toBe(true);
    expect(await publishUpdate()).toEqual(refused);

    // What the author is told on the site: each refusal names what is full, and the limit.
    const post = async (path: string, body: unknown = {}) =>
      (await (
        await app.request(`/api/author/petitions/${full.petitionId}/${path}?lang=en`, {
          method: "POST",
          headers: {
            origin: h.context.config.site.origin,
            cookie: sessionCookie(dependencies, author),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
      ).json()) as { nonce: string; message: string };
    const told = async (
      route: string,
      nonceRoute: string,
      request: (nonce: Uint8Array, assertion: (challenge: Uint8Array) => unknown) => Promise<object>,
    ) => {
      const { nonce } = await post(`${nonceRoute}/nonce`);
      const body = await request(fromBase64Url(nonce), (challenge) => h.fakeAssertion(author.credentialId, challenge));
      return (await post(route, { ...body, nonce })).message;
    };
    const messages = [
      await told("goals", "goals", async (nonce, assertion) => ({
        goals: { milestones: [8, 80] },
        assertion: assertion(await lifecycleChallenge(full.petitionId, "goals", { milestones: [8, 80] }, nonce)),
      })),
      await told("reviewed-count", "lifecycle", async (nonce, assertion) => ({
        count: 3,
        assertion: assertion(await reviewedCountChallenge(full.petitionId, full.versionHash, { count: 3 }, nonce)),
      })),
      await told("updates", "updates", async (nonce, assertion) => ({
        action: update,
        assertion: assertion(await lifecycleChallenge(full.petitionId, "petition-update", update, nonce)),
      })),
    ];
    const t = dependencies.translator("en");
    expect(messages).toEqual(
      ["goals", "reviewed-count", "update"].map((kind) =>
        t.t(`error.changes-full.${kind}`, { limit: MAX_CHANGES_PER_DAY }),
      ),
    );
    for (const message of messages) expect(message).toContain(String(MAX_CHANGES_PER_DAY));
    expect(new Set(messages).size).toBe(3);

    h.clock.advanceDays(1);
    expect((await changeTo({ milestones: [7, 70] })).ok).toBe(true);
    expect((await report(4)).ok).toBe(true);
    expect((await publishUpdate()).ok).toBe(true);
  });

  it("refuses other accounts, replayed nonces and invalid values", async () => {
    const outcome = await change(other, { milestones: [] });
    expect(outcome.ok ? undefined : outcome.error).toBe("not-author");
    const goals: Goals = { milestones: [] };
    const nonce = await requestGoalsNonce(h.context, p.petitionId);
    const assertion = h.fakeAssertion(
      author.credentialId,
      await lifecycleChallenge(p.petitionId, "goals", goals, nonce),
    );
    expect((await changeGoals(h.context, p.petitionId, goals, nonce, assertion)).ok).toBe(true);
    const replay = await changeGoals(h.context, p.petitionId, goals, nonce, assertion);
    expect(replay.ok ? undefined : replay.error).toBe("challenge-invalid");
    const invalid = await change(author, { theme: "#ff0000", milestones: [] } as unknown as Goals);
    expect(invalid.ok ? undefined : invalid.error).toBe("request-invalid");
  });
});
