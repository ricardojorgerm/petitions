// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, today } from "@petitions/core";
import { randomBytes } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { buildDependencies, type ServerDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("public social proof", () => {
  let h: TestHarness;
  let deps: ServerDependencies;
  let app: ReturnType<typeof createApp>;
  let id: string;
  let day: string;
  beforeAll(async () => {
    h = await createHarness();
    const author = await registerMember(h);
    const published = await publish(h, author, { slug: "public-support", closesInDays: 5 });
    id = published.petitionId;
    day = today(h.context);
    // Real public-log fixtures; queued intake must not contribute to the feed.
    for (const [date, count] of [
      [day, 15],
      [addDays(day, -1), 2],
      [addDays(day, -30), 1],
    ] as const)
      for (let n = 0; n < count; n++)
        await h.database.sql`insert into submissions_log (petition_id, seq, ciphertext_hash, entry_hash, day)
          values (${id}, (select coalesce(max(seq), 0) + 1 from submissions_log where petition_id = ${id}),
            ${randomBytes(32)}, ${randomBytes(32)}, ${date})`;
    await h.context.storage.queueSubmissionsLog({
      petitionId: id,
      ciphertextHash: randomBytes(32),
      slotNo: 999999999,
      slotMinutes: 15,
      day,
    });
    deps = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    app = createApp(deps);
  });
  afterAll(async () => h?.close());

  it("renders bounded per-day rows, truthful momentum and a real deadline for every visitor", async () => {
    const response = await app.request("/public-support?lang=en");
    const body = await response.text();
    expect(body).toContain('class="momentum"');
    expect(body).toMatch(/class="momentum"><svg class="icon"[^>]*aria-hidden="true"/);
    expect(body).toContain("Closes in 5 days");
    expect(body).toContain("Names are never shown.");
    expect(body).not.toContain("999999999");
    expect(body).not.toContain("About an hour");
    // One panel, one line per day with signatures (two days here), never one per signature.
    expect(body.match(/class="activity-signed"/g)).toHaveLength(2);
    expect(body.match(/id="activity-title"/g)).toHaveLength(1);
    expect(body).toContain("The petition was launched");
    expect(body).not.toContain(">Publication<");
    const other = await (
      await app.request("/public-support?lang=en", { headers: { cookie: "session=invalid" } })
    ).text();
    expect(other).toBe(body);
    expect(body).toContain('property="og:image"');
    expect(body).toContain("/public-support/partilhar/preview.png");
  });

  it("uses absolute activity dates and suppresses momentum when publication stalls across midnight", async () => {
    deps.actualClock = { now: () => new Date(`${addDays(day, 1)}T10:00:00Z`) };
    const body = await (await app.request("/public-support?lang=en")).text();
    expect(body).not.toContain('class="momentum"');
    expect(body).not.toContain(">Today</time>");
    expect(body).not.toContain(">Yesterday</time>");
    expect(body).not.toContain("Closes in 5 days");
    delete deps.actualClock;
  });

  it("gives the preview card a new address once signing is blocked, as the card then says", async () => {
    const image = async () =>
      /property="og:image" content="([^"]+)"/.exec(await (await app.request("/public-support")).text())![1];
    const open = await image();
    await h.database.sql`update petitions set signatures_blocked = true where id = ${id}`;
    try {
      expect(await image()).not.toBe(open);
    } finally {
      await h.database.sql`update petitions set signatures_blocked = false where id = ${id}`;
    }
    expect(await image()).toBe(open);
  });

  it("serves a deterministic PNG in the document language and blocks it immediately on moderation", async () => {
    const image = await app.request("/public-support/partilhar/preview.png");
    expect(image.status).toBe(200);
    // Short public caching on a versioned address; visibility is still checked on every request served.
    expect(image.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(image.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(image.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await image.arrayBuffer());
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
    // The same address gives the same image; another language is another card.
    const again = await app.request("/public-support/partilhar/preview.png");
    expect(Buffer.from(await again.arrayBuffer())).toEqual(png);
    const english = await app.request("/public-support/partilhar/preview.png?lang=en");
    expect(Buffer.from(await english.arrayBuffer())).not.toEqual(png);
  });
});
