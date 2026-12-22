// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";
import { today } from "@petitions/core";
import { randomBytes, toBase64Url } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import {
  registerMember,
  publish,
  prepareSignature,
  sessionCookie,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

it("keeps a public author's identity out of their anonymous signature on another petition", async () => {
  const h = await createHarness();
  try {
    const visibleAuthor = await registerMember(h),
      recipient = await registerMember(h);
    await registerMember(h);
    await h.context.storage.putProfile({
      accountId: visibleAuthor.accountId,
      handle: "public-writer",
      displayName: "Public Writer",
      bio: "Public author profile",
      website: "",
      contactRelay: false,
      memberSince: today(h.context),
    });
    await openLog(h);
    const own = await publish(h, visibleAuthor, { slug: "public-writer-petition" });
    const other = await publish(h, recipient, { slug: "different-author-petition" });
    await h.closeSlot();
    const deps = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      clock: h.clock,
      mailer: { send: async () => undefined },
    });
    const app = createApp({ ...deps, context: h.context });
    expect(await (await app.request("/u/public-writer")).text()).toContain("Public Writer");
    expect(await (await app.request(`/api/petitions/${own.petitionId}/document`)).text()).toContain(
      visibleAuthor.accountId,
    );
    const signed = await prepareSignature(h, visibleAuthor, other, { fullName: "Public Writer" });
    const publicIdentity = [
      visibleAuthor.accountId,
      visibleAuthor.credentialId,
      toBase64Url(visibleAuthor.credentialPublicKey),
      visibleAuthor.commitment,
      "Public Writer",
    ];
    for (const value of publicIdentity) expect(JSON.stringify(signed.body)).not.toContain(value);
    const cookie = sessionCookie(deps, visibleAuthor);
    const readCredential = vi.spyOn(h.context.storage, "getCredential");
    const submit = (withCookie: boolean) =>
      app.request("/api/submissions", {
        method: "POST",
        headers: {
          origin: h.context.config.site.origin,
          "content-type": "application/json",
          ...(withCookie ? { cookie } : {}),
        },
        body: JSON.stringify(signed.body),
      });
    const first = await submit(true),
      repeated = await submit(false);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(await repeated.text());
    expect(readCredential).not.toHaveBeenCalled(); // Even a supplied session cannot identify this handler.
    readCredential.mockRestore();
    const retained = JSON.stringify(
      await h.database.sql`select * from submissions where petition_id=${other.petitionId}`,
    );
    for (const value of [...publicIdentity, signed.body.proof.nullifier]) expect(retained).not.toContain(value);
    await h.closeSlot();
    const exposed = await (await app.request(`/api/petitions/${other.petitionId}/submissions-log`)).text();
    for (const value of publicIdentity) expect(exposed).not.toContain(value);
  } finally {
    await h.close();
  }
});
