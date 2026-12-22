// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { portugal } from "@petitions/region-pt";
import { computeVersionHash, randomBytes, toHex } from "@petitions/crypto";
import { today } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember, retrieve, sessionCookie } from "@petitions/test-helpers/integration/actors";
import { buildDependencies, type ServerDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { buildPetitionViewModel } from "../src/routes/pages.ts";
import { authorIdentityView } from "@petitions/rendering";

let h: TestHarness;
let deps: ServerDependencies;
let member: Awaited<ReturnType<typeof registerMember>>;
let petition: Awaited<ReturnType<typeof publish>>;
beforeAll(async () => {
  h = await createHarness();
  member = await registerMember(h);
  petition = await publish(h, member, { slug: "extension-author" });
  await h.context.storage.putProfile({
    accountId: member.accountId,
    handle: "extension-author",
    displayName: "Personal Name",
    bio: "",
    website: "",
    contactRelay: false,
    contact: "old@external.test",
    memberSince: today(h.context),
  });
  deps = await buildDependencies({
    config: h.context.config,
    region: portugal,
    storage: h.context.storage,
    serverSecret: randomBytes(32),
    mailer: { send: async () => {} },
    clock: h.clock,
  });
});
afterAll(() => h?.close());

it("shares live profile status and does not expose a contact before POST", async () => {
  deps.resolveAuthorIdentity = async () => ({
    name: "Current Organization",
    status: "verified",
    identifier: { label: "Registration", value: "123" },
    domain: "official.test",
  });
  deps.resolveAuthorContact = async () => "inquiry@official.test";
  let app = createApp(deps);
  const response = await app.request("/u/extension-author");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const profile = await response.text();
  expect(profile).toContain("Current Organization");
  expect(profile).toContain('data-verification="verified"');
  expect(profile).not.toContain("inquiry@official.test");
  const reveal = () =>
    app.request("/u/extension-author/contacto", { method: "POST", headers: { origin: deps.config.site.origin } });
  const result = await (await reveal()).text();
  expect(result).toContain("inquiry@official.test");
  expect(result).not.toContain("old@external.test");
  deps.resolveAuthorContact = async () => undefined;
  expect((await reveal()).status).toBe(404);
  deps.resolveAuthorIdentity = async () => undefined;
  app = createApp(deps);
  expect(await (await app.request("/u/extension-author")).text()).toContain('data-verification="unverified"');
});

it("passes explicit petition attribution and marks the identity with the author's profile handle", async () => {
  const row = (await h.context.storage.getPetition(petition.petitionId))!;
  const version = (await h.context.storage.getPetitionVersion(row.id))!;
  const document = JSON.parse(version.document!);
  const resolver = vi.fn(async () => ({ name: "Attributed", status: "verified" as const }));
  deps.resolveAuthorIdentity = resolver;
  const model = await buildPetitionViewModel(deps, row, document);
  expect(resolver).toHaveBeenCalledWith({ accountId: member.accountId, petitionId: row.id });
  expect(model.author.identity).toMatchObject({ name: "Attributed", handle: "extension-author" });
});

it("keeps the signed contact opening off both public document routes", async () => {
  deps.resolveAuthorIdentity = async () => undefined;
  const app = createApp(deps);
  const origin = deps.config.site.origin;
  for (const path of ["/extension-author/documento.json", `/api/petitions/${petition.petitionId}/document`]) {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.document).not.toContain("autora@example.org");
    expect(JSON.parse(body.document)).not.toHaveProperty("contactOpening");
    expect(toHex(await computeVersionHash(JSON.parse(body.document)))).toBe(toHex(petition.versionHash));
    // There is no other form to ask for: a POST is no route.
    expect((await app.request(path, { method: "POST", headers: { origin } })).ok).toBe(false);
  }
  const reveal = await app.request("/extension-author/autor/contacto", { method: "POST", headers: { origin } });
  expect(await reveal.text()).toContain("mailto:autora@example.org");
});

it("names page extensions, with their integrity, to a signed-in browser and on no page", async () => {
  const extensions = { file: "extensions.js", integrity: "sha384-c" };
  const built = () =>
    createApp({ ...deps, assets: { ...deps.assets, entries: { ...deps.assets.entries, extensions } } });
  deps.pageExtensions = [
    {
      script: { src: "/plugins/x/hook.js", integrity: "sha384-a" },
      style: { href: "/plugins/x/hook.css", integrity: "sha384-b" },
    },
  ];
  try {
    const app = createApp(deps);
    const slug = "/extension-author";
    for (const path of [
      ...["/", "/conta", "/criar", "/ajuda", "/termos", "/registos", "/denunciar", "/confirmar", "/retirar"],
      ...["/u/extension-author", slug, `${slug}/assinar`, `${slug}/retirar`, `${slug}/partilhar`, `${slug}/autor`],
      `/autor/${petition.petitionId}/ferramentas`,
    ]) {
      const answer = await app.request(path);
      expect(answer.status, path).toBe(200);
      expect(await answer.text(), path).not.toContain("/plugins/x/");
    }
    // The loader itself is offered only where there is something to load.
    expect(await (await built().request("/conta")).text()).toContain('id="extensions-script"');
    const anonymous = await app.request("/api/account/extensions");
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("/plugins/x/");
  } finally {
    delete deps.pageExtensions;
  }
  expect(await (await built().request("/conta")).text()).not.toContain('id="extensions-script"');
});

it("escapes identity fields and never renders unsafe navigation or verified fields for an unverified identity", () => {
  const t = deps.translator("en");
  const view = String(
    authorIdentityView(t, {
      name: "<script>",
      status: "unverified",
      identifier: { label: "Secret", value: "hidden" },
      profilePath: "//evil.test",
      contactPath: "javascript:alert(1)",
    }),
  );
  expect(view).toContain("Not verified");
  expect(view).toContain("&lt;script&gt;");
  expect(view).not.toContain("hidden");
  expect(view).not.toContain("href=");
});

it("uses only the attributed live inquiry contact on petition disclosure and fails closed on lookup failure", async () => {
  const row = (await h.context.storage.getPetition(petition.petitionId))!;
  const read = vi.spyOn(deps.context.storage, "getPetitionBySlug").mockResolvedValue(row);
  try {
    deps.resolveAuthorIdentity = async () => ({ name: "Attributed Organization", status: "verified" });
    deps.resolveAuthorContact = async () => "data@official.test";
    const app = createApp(deps);
    const before = await app.request("/extension-author/autor");
    expect(before.headers.get("cache-control")).toBe("no-store");
    expect(await before.text()).not.toContain("data@official.test");
    const reveal = () =>
      app.request("/extension-author/autor/contacto", { method: "POST", headers: { origin: deps.config.site.origin } });
    expect(await (await reveal()).text()).toContain("data@official.test");
    deps.resolveAuthorContact = async () => {
      throw Error("unavailable");
    };
    expect((await reveal()).status).toBe(404);
    deps.resolveAuthorIdentity = async () => {
      throw Error("unavailable");
    };
    expect((await reveal()).status).toBe(404);
    expect((await app.request("/u/extension-author")).status).toBe(200);
    expect(await (await app.request("/u/extension-author")).text()).toContain('data-verification="unverified"');
  } finally {
    read.mockRestore();
  }
});

it("validates profile changes before writing and renders configured account links", async () => {
  const profile = (await h.context.storage.getProfileByAccount(member.accountId))!;
  deps.validateProfile = vi.fn(async () => "invalid extension fields");
  deps.accountExtensions = [
    { href: "/conta/extension", label: "Extension settings" },
    { href: "//evil.test", label: "Unsafe" },
  ];
  const app = createApp(deps);
  const cookie = sessionCookie(deps, member);
  const response = await app.request("/api/account/profile", {
    method: "PUT",
    headers: { origin: deps.config.site.origin, "content-type": "application/json", cookie },
    body: JSON.stringify({ ...profile, displayName: "Changed" }),
  });
  expect(response.status).toBe(400);
  expect(deps.validateProfile).toHaveBeenCalledWith(
    expect.objectContaining({ accountId: member.accountId, displayName: "Changed" }),
  );
  expect((await h.context.storage.getProfileByAccount(member.accountId))?.displayName).toBe("Personal Name");
  const page = await (await app.request("/conta")).text();
  expect(page).toContain('href="/conta/extension"');
  expect(page).toContain("Extension settings");
  expect(page).not.toContain("//evil.test");
});

it("counts an author's retrievals over all their public petitions", async () => {
  const second = await publish(h, member, { slug: "extension-author-second" });
  await retrieve(h, member, petition);
  await retrieve(h, member, second);
  const profile = await (await createApp(deps).request("/u/extension-author")).text();
  expect(profile).toContain("Descarregamentos de assinaturas: 2");
});
