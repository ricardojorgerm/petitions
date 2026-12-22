// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The email-wait strings follow the slot length in force: a new epoch that changes it changes what the next
 * page says, in its markup and in its script's messages, without a restart.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { randomBytes } from "@petitions/crypto";
import { withSettings } from "@petitions/core";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, type PublishedPetition, openLog } from "@petitions/test-helpers/integration/actors";
import { buildDependencies, type ServerDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

let harness: TestHarness;
let dependencies: ServerDependencies;
let petition: PublishedPetition;

beforeAll(async () => {
  harness = await createHarness();
  const author = await registerMember(harness);
  await registerMember(harness);
  await registerMember(harness);
  await openLog(harness);
  petition = await publish(harness, author);
  dependencies = await buildDependencies({
    config: harness.context.config,
    region: portugal,
    storage: harness.context.storage,
    serverSecret: randomBytes(32),
    mailer: createCaptureMailer(),
    clock: harness.clock,
  });
});
afterAll(() => harness.close());

it("a new slot length changes the wait the signing page states, in its markup and its script's messages", async () => {
  const app = createApp(dependencies);
  const signingPage = async () => {
    const response = await app.request(`/${petition.slug}/assinar`);
    expect(response.status).toBe(200);
    const markup = await response.text();
    const data = /<script type="application\/json" id="page-data">([^<]*)<\/script>/.exec(markup)?.[1];
    const messages = (JSON.parse(data!) as { messages: Record<string, string> }).messages;
    return {
      markup,
      wait: messages["sign.email.wait"]!,
      waitPrivate: messages["sign.email.waitPrivate"]!,
      hint: messages["sign.email.privateHint"]!,
    };
  };
  const before = await signingPage();
  // No extra wait: the next sending moment, within one slot; the "more time" option ends a slot after a day.
  expect(before.wait).toMatch(/15\s*min/);
  expect(before.hint).toMatch(/24\s*h\s*15\s*min/);
  expect(before.markup).toContain(before.wait);
  // The card after "wait longer" states the longer window, in the sentence the normal one uses.
  expect(before.waitPrivate).toMatch(/24\s*h\s*15\s*min/);

  const t = dependencies.translator("pt-PT");
  dependencies.context.adoptSettings(withSettings(dependencies.context.settings(), { slotMinutes: 30 }));
  const after = await signingPage();
  expect(after.wait).toMatch(/30\s*min/);
  expect(after.wait).not.toMatch(/15\s*min/);
  expect(after.hint).toMatch(/24\s*h\s*30\s*min/);
  expect(after.markup).toContain(after.wait);
  expect(after.markup).not.toContain(before.wait);
  // A translator made before the change follows it too.
  expect(t.t("sign.email.wait")).toBe(after.wait);
});
