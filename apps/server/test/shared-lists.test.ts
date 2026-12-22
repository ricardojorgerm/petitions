// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A delivery list shared as a link, through the site's routes, on an in-memory list store. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schedulerTick, sweepSharedLists } from "@petitions/core";
import { PART_BYTES, PDF_OPENING } from "@petitions/core/shared-lists";
import { concatBytes, randomBytes, toBase64Url } from "@petitions/crypto";
import { solveWork } from "@petitions/crypto/work";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  openLog,
  prepareSignature,
  publish,
  registerMember,
  removePetition,
  retrieve,
  sessionCookie,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";
import { memorySharedFiles } from "@petitions/test-helpers/integration/shared-files";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

/** A translation whose request is 15,000 characters: two make a document long enough for a list of two parts. */
const longText = (title: string) => ({
  title,
  summary: "A long petition.",
  sections: [{ id: "pedido", title: "The request", body: "x".repeat(15_000) }],
});
const TWO_PARTS = PART_BYTES + 1_000;
const newFileId = () => toBase64Url(randomBytes(16));

/** A locked file's bytes as the site checks them: the PDF's opening, then bytes it cannot read. */
const lockedFile = (bytes: number) =>
  concatBytes(PDF_OPENING, new Uint8Array(bytes - PDF_OPENING.length).fill(Math.floor(Math.random() * 256)));
const partsOf = (file: Uint8Array) => [file.subarray(0, PART_BYTES), file.subarray(PART_BYTES)].filter((p) => p.length);

describe("a delivery list shared as a link", () => {
  let h: TestHarness;
  let author: Member;
  let admin: Member;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  const files = memorySharedFiles();

  const asAuthor = (method: string, path: string, body?: unknown, as: Member = author) =>
    app.request(`/api/author/petitions/${path}`, {
      method,
      headers: {
        origin: h.context.config.site.origin,
        cookie: sessionCookie(dependencies, as),
        ...(body instanceof Uint8Array
          ? { "content-type": "application/octet-stream", "content-length": String(body.length) }
          : body === undefined
            ? {}
            : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }),
    });
  const start = (p: PublishedPetition, request: { exportNo: number; fileId: string }, as?: Member) =>
    asAuthor("POST", `${p.petitionId}/shared`, { ...request, authorLink: "c2VhbGVkLWxpbms" }, as);
  const putPart = (p: PublishedPetition, fileId: string, n: number, bytes: Uint8Array, as?: Member) =>
    asAuthor("PUT", `${p.petitionId}/shared/parts/${n}?fileId=${fileId}`, bytes, as);
  const complete = (p: PublishedPetition, request: { fileId: string; bytes: number }) =>
    asAuthor("POST", `${p.petitionId}/shared/complete`, request);
  const storedOf = (fileId: string) => [...files.objects.keys()].filter((name) => name.startsWith(`${fileId}/`));
  const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error;

  const facts = (fileId: string) => app.request(`/api/shared/${fileId}`);
  const press = (fileId: string) =>
    app.request(`/api/shared/${fileId}/download`, {
      method: "POST",
      headers: { origin: h.context.config.site.origin },
    });
  const part = (fileId: string, n: number, token: string, fetchMetadata = { site: "same-origin", dest: "empty" }) =>
    app.request(`/api/shared/${fileId}/parts/${n}`, {
      headers: { "sec-fetch-site": fetchMetadata.site, "sec-fetch-dest": fetchMetadata.dest, "x-list-token": token },
    });
  const tokenOf = async (fileId: string) => ((await (await press(fileId)).json()) as { token: string }).token;

  /** A petition with a list opened today; its document is long when `long`. */
  async function openedPetition(long = false) {
    const p = await publish(
      h,
      author,
      long ? { translations: { en: longText("A long petition"), es: longText("Una petición larga") } } : {},
    );
    const { exportNo } = await retrieve(h, author, p);
    return { p, exportNo };
  }

  /** Shares a list of `bytes` for `p`'s opening `exportNo`: started, every part stored, completed. */
  async function share(p: PublishedPetition, exportNo: number, bytes = 50_000) {
    const fileId = newFileId();
    const file = lockedFile(bytes);
    expect((await start(p, { exportNo, fileId })).status).toBe(200);
    for (const [index, bytesOfPart] of partsOf(file).entries())
      expect((await putPart(p, fileId, index + 1, bytesOfPart)).status).toBe(200);
    expect((await complete(p, { fileId, bytes })).status).toBe(200);
    return { fileId, file };
  }

  beforeAll(async () => {
    h = await createHarness({ sharedLists: { downloadsPerLink: 2 }, rateLimits: { requestsPerIpPerMinute: 1000 } });
    author = await registerMember(h);
    admin = await registerMember(h);
    await h.database
      .sql`insert into administrator(singleton,account_id,setup_pending) values(true,${admin.accountId},false)`;
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      clock: h.clock,
      mailer: createCaptureMailer(),
      serverSecret: randomBytes(32),
      sharedFiles: files,
    });
    dependencies.context.assertions = h.context.assertions;
    app = createApp(dependencies);
  });
  afterAll(async () => h?.close());

  it("refuses an upload without a current logged opening, for another's petition, under a name already used, or for an opening already shared", async () => {
    const p = await publish(h, author);
    const request = { exportNo: 1, fileId: newFileId() };
    expect(await errorOf(await start(p, request))).toBe("export-not-current");
    const { exportNo } = await retrieve(h, author, p);
    expect(await errorOf(await start(p, { ...request, exportNo: exportNo + 1 }))).toBe("export-not-current");
    expect(await errorOf(await start(p, request, await registerMember(h)))).toBe("petition-not-found");
    const { fileId } = await share(p, exportNo);
    expect((await asAuthor("DELETE", `${p.petitionId}/shared`)).status).toBe(200);
    expect(await errorOf(await start(p, { ...request, fileId: newFileId() }))).toBe("export-already-shared");
    const { exportNo: next } = await retrieve(h, author, p);
    expect(await errorOf(await start(p, { exportNo: next, fileId }))).toBe("list-invalid");
    // An opening of the day before yesterday is no longer current.
    const later = await openedPetition();
    h.clock.advanceDays(2);
    expect(await errorOf(await start(later.p, { ...request, exportNo: later.exportNo }))).toBe("export-not-current");
  });

  it("takes parts only in order, each full but the last, the first starting with the PDF's opening; the last may come again", async () => {
    const { p, exportNo } = await openedPetition(true);
    const fileId = newFileId();
    const file = lockedFile(TWO_PARTS);
    const [first, second] = partsOf(file);
    await start(p, { exportNo, fileId });
    const notPdf = first!.slice();
    notPdf[0] = 0x25 ^ 1;
    expect(await errorOf(await putPart(p, fileId, 1, notPdf))).toBe("list-invalid");
    expect(await errorOf(await putPart(p, fileId, 2, second!))).toBe("list-invalid");
    expect(storedOf(fileId)).toEqual([]);
    // A short part is the last: nothing may follow it.
    const short = file.subarray(0, 50_000);
    expect((await putPart(p, fileId, 1, short)).status).toBe(200);
    expect(await errorOf(await putPart(p, fileId, 2, second!))).toBe("list-invalid");
    // The last part may come again, with its length.
    expect(await errorOf(await putPart(p, fileId, 1, file.subarray(0, 40_000)))).toBe("list-invalid");
    const retry = short.slice();
    retry[PDF_OPENING.length] = retry[PDF_OPENING.length]! ^ 1;
    expect((await putPart(p, fileId, 1, retry)).status).toBe(200);
    expect(files.objects.get(`${fileId}/1`)).toEqual(short);
  });

  it("checks the named upload before consuming the part", async () => {
    const { p, exportNo } = await openedPetition();
    const obsolete = newFileId();
    const fileId = newFileId();
    await start(p, { exportNo, fileId: obsolete });
    await start(p, { exportNo, fileId });
    const bytes = lockedFile(50_000);
    const url = `https://test.example/api/author/petitions/${p.petitionId}/shared/parts/1?fileId=${obsolete}`;
    const request = new Request(url, {
      method: "PUT",
      headers: {
        origin: h.context.config.site.origin,
        cookie: sessionCookie(dependencies, author),
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
      body: new Uint8Array(bytes),
    });
    expect(await errorOf(await app.fetch(request))).toBe("not-found");
    expect(request.bodyUsed).toBe(false);
    expect(storedOf(fileId)).toEqual([]);
    expect((await putPart(p, fileId, 1, bytes)).status).toBe(200);
  });

  it("makes a link downloadable only once the site holds the whole file its author sent; a new link stops the old one, whose parts the sweep removes", async () => {
    const { p, exportNo } = await openedPetition(true);
    const fileId = newFileId();
    const file = lockedFile(TWO_PARTS);
    const [first, second] = partsOf(file);
    await start(p, { exportNo, fileId });
    expect((await putPart(p, fileId, 1, first!)).status).toBe(200);
    expect((await putPart(p, fileId, 1, first!)).status).toBe(200);
    expect(await errorOf(await complete(p, { fileId, bytes: TWO_PARTS }))).toBe("list-invalid");
    expect((await facts(fileId)).status).toBe(404);
    expect((await putPart(p, fileId, 2, second!)).status).toBe(200);
    expect(await errorOf(await complete(p, { fileId: newFileId(), bytes: TWO_PARTS }))).toBe("list-invalid");
    expect((await complete(p, { fileId, bytes: TWO_PARTS })).status).toBe(200);
    // The answer was lost: asked again, the site answers the same.
    expect((await complete(p, { fileId, bytes: TWO_PARTS })).status).toBe(200);
    expect(await (await facts(fileId)).json()).toMatchObject({ bytes: TWO_PARTS, downloadsLeft: 2 });
    const page = (await (await asAuthor("GET", `${p.petitionId}/author`)).json()) as { sharedList: unknown };
    expect(page.sharedList).toMatchObject({ bytes: TWO_PARTS, downloads: 0, downloadsAllowed: 2 });

    const { exportNo: next } = await retrieve(h, author, p);
    const newer = await share(p, next);
    expect((await facts(fileId)).status).toBe(404);
    expect((await facts(newer.fileId)).status).toBe(200);
    await sweepSharedLists(dependencies.context, files);
    expect([...files.objects.keys()].filter((name) => name.startsWith(fileId))).toEqual([]);
    expect(files.objects.has(`${newer.fileId}/1`)).toBe(true);
  });

  it("counts each press once, refuses the press past the limit, and serves the parts to its token without counting again", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId, file } = await share(p, exportNo);
    const token = await tokenOf(fileId);
    for (let fetches = 0; fetches < 2; fetches++) {
      const response = await part(fileId, 1, token);
      expect(response.headers.get("content-disposition")).toBe("attachment");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(file);
    }
    expect(await (await facts(fileId)).json()).toMatchObject({ downloadsLeft: 1 });
    expect((await press(fileId)).status).toBe(200);
    expect(await errorOf(await press(fileId))).toBe("downloads-used-up");
    const page = (await (await asAuthor("GET", `${p.petitionId}/author`)).json()) as { sharedList: unknown };
    expect(page.sharedList).toMatchObject({ downloads: 2 });
  });

  it("reports a part's length to HEAD without opening the object", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId, file } = await share(p, exportNo);
    const token = await tokenOf(fileId);
    files.reachable = false;
    try {
      const response = await app.request(`/api/shared/${fileId}/parts/1`, {
        method: "HEAD",
        headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "x-list-token": token },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe(String(file.length));
    } finally {
      files.reachable = true;
    }
  });

  it("hides an expired link from its author and declines to extend it before the sweep", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId, file } = await share(p, exportNo);
    h.clock.advanceDays(91);
    const response = await asAuthor("GET", `${p.petitionId}/author`);
    expect(await response.json()).toMatchObject({ sharedList: null });
    expect(await errorOf(await asAuthor("POST", `${p.petitionId}/shared/extend`))).toBe("not-found");
    expect(await errorOf(await complete(p, { fileId, bytes: file.length }))).toBe("not-found");
  });

  it("gives each press its own part allowance and accepts a minute of replica clock skew", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId } = await share(p, exportNo);
    const token = await tokenOf(fileId);
    const next = await tokenOf(fileId);
    expect(next).not.toBe(token);
    h.clock.advanceMinutes(-1);
    for (let attempt = 0; attempt < 48; attempt++) {
      const response = await part(fileId, 1, token);
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    expect(await errorOf(await part(fileId, 1, token))).toBe("daily-limit");
    const other = await part(fileId, 1, next);
    expect(other.status).toBe(200);
    await other.body?.cancel();
  });

  it("serves a part only to this site's own page or worker, with a token from a press on that link", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId } = await share(p, exportNo);
    const token = await tokenOf(fileId);
    expect((await part(fileId, 1, token, { site: "same-origin", dest: "document" })).status).toBe(403);
    expect((await part(fileId, 1, token, { site: "cross-site", dest: "empty" })).status).toBe(403);
    const forged = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect((await part(fileId, 1, forged)).status).toBe(400);
    expect((await part(toBase64Url(randomBytes(16)), 1, token)).status).toBe(400);
    expect((await part(fileId, 2, token)).status).toBe(404);
    h.clock.advanceMinutes(6 * 60 + 1);
    expect((await part(fileId, 1, token)).status).toBe(400);
  });

  it("answers not found for a deleted, purged, erased or expired petition's link, and the sweep removes its parts", async () => {
    const shared = [];
    for (let index = 0; index < 4; index++) {
      const { p, exportNo } = await openedPetition();
      shared.push({ p, ...(await share(p, exportNo)) });
    }
    const [deleted, purged, erased, expired] = shared;
    expect((await asAuthor("DELETE", `${deleted!.p.petitionId}/shared`)).status).toBe(200);
    await h.context.storage.purgePetitionData(purged!.p.petitionId);
    expect((await removePetition(h, erased!.p, admin)).ok).toBe(true);
    for (const { fileId } of [deleted!, purged!, erased!]) expect((await facts(fileId)).status).toBe(404);
    expect((await facts(expired!.fileId)).status).toBe(200);
    h.clock.advanceDays(91);
    expect((await facts(expired!.fileId)).status).toBe(404);
    // The housekeeping ends the expired link; the sweep removes every ended one's parts.
    await schedulerTick(h.context);
    await sweepSharedLists(dependencies.context, files);
    for (const { fileId } of shared) expect(files.objects.has(`${fileId}/1`)).toBe(false);
  });

  it("answers busy when the store is unreachable, and records nothing: the part is taken when it comes again", async () => {
    const { p, exportNo } = await openedPetition();
    const fileId = newFileId();
    const file = lockedFile(50_000);
    await start(p, { exportNo, fileId });
    files.reachable = false;
    try {
      expect(await errorOf(await putPart(p, fileId, 1, file))).toBe("busy");
    } finally {
      files.reachable = true;
    }
    expect(await errorOf(await complete(p, { fileId, bytes: file.length }))).toBe("list-invalid");
    expect((await putPart(p, fileId, 1, file)).status).toBe(200);
    expect((await complete(p, { fileId, bytes: file.length })).status).toBe(200);
  });

  it("refuses a part past what the list's opening can make, ending the upload: the sweep leaves nothing of it", async () => {
    const { p, exportNo } = await openedPetition(true);
    const fileId = newFileId();
    const file = lockedFile(PART_BYTES + 2_000_000);
    const [first, second] = partsOf(file);
    await start(p, { exportNo, fileId });
    expect((await putPart(p, fileId, 1, first!)).status).toBe(200);
    expect(await errorOf(await putPart(p, fileId, 2, second!))).toBe("list-too-large");
    expect(await errorOf(await complete(p, { fileId, bytes: file.length }))).toBe("not-found");
    await sweepSharedLists(dependencies.context, files);
    expect(storedOf(fileId)).toEqual([]);
  });

  it("sweeps an upload that never completed, a part stored but not recorded too, once it is dropped or expires", async () => {
    const dropped = [];
    for (let index = 0; index < 2; index++) {
      const { p, exportNo } = await openedPetition(true);
      const fileId = newFileId();
      const [first, second] = partsOf(lockedFile(TWO_PARTS));
      await start(p, { exportNo, fileId });
      expect((await putPart(p, fileId, 1, first!)).status).toBe(200);
      // The server stopped between storing the next part and recording it.
      files.objects.set(`${fileId}/2`, second!);
      dropped.push({ p, exportNo, fileId });
    }
    const [replaced, expired] = dropped;
    await start(replaced!.p, { exportNo: replaced!.exportNo, fileId: newFileId() });
    await sweepSharedLists(dependencies.context, files);
    expect(storedOf(replaced!.fileId)).toEqual([]);
    expect(storedOf(expired!.fileId)).toHaveLength(2);
    h.clock.advanceDays(2);
    await schedulerTick(h.context);
    await sweepSharedLists(dependencies.context, files);
    expect(storedOf(expired!.fileId)).toEqual([]);
  });

  /** `promise`, or a failure once it has kept the test waiting `milliseconds`. */
  const within = <T>(promise: T | Promise<T>, milliseconds = 5_000) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("still waiting")), milliseconds)),
    ]);
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it("takes a signature while uploads are stalled in the store", async () => {
    const uploads = [];
    for (let index = 0; index < h.context.storage.transactionsAtOnce; index++) {
      const other = await registerMember(h);
      const p = await publish(h, other);
      const { exportNo } = await retrieve(h, other, p);
      const file = lockedFile(50_000);
      const fileId = newFileId();
      await start(p, { exportNo, fileId }, other);
      uploads.push({ p, file, fileId, other });
    }
    const signer = await registerMember(h);
    await openLog(h);
    await schedulerTick(h.context);
    const petition = await publish(h, author);
    const { body } = await prepareSignature(h, signer, petition, { fullName: "Synthetic Signer" });
    const resume = files.stall();
    try {
      const sending = uploads.map(({ p, file, fileId, other }) => putPart(p, fileId, 1, file, other));
      // Every upload that can reach the store gets there.
      await until(() => files.waiting > 0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const signed = await within(
        app.request("/api/submissions", {
          method: "POST",
          headers: { origin: h.context.config.site.origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(signed.status).toBe(200);
      resume();
      await Promise.all(sending);
    } finally {
      resume();
    }
  });

  it("leaves nothing in the store of an upload dropped while its part was on its way", async () => {
    const { p, exportNo } = await openedPetition();
    const fileId = newFileId();
    const file = lockedFile(50_000);
    await start(p, { exportNo, fileId });
    const resume = files.stall();
    try {
      const sending = putPart(p, fileId, 1, file);
      await until(() => files.waiting > 0);
      const replaced = { exportNo, fileId: newFileId() };
      expect((await within(start(p, replaced))).status).toBe(200);
      await sweepSharedLists(dependencies.context, files);
      resume();
      expect(await errorOf(await sending)).toBe("not-found");
    } finally {
      resume();
    }
    await sweepSharedLists(dependencies.context, files);
    expect(files.objects.has(`${fileId}/1`)).toBe(false);
  });

  it("continues cleanup when one file's delete fails, then retries it on the next sweep", async () => {
    const { p, exportNo } = await openedPetition();
    const first = await share(p, exportNo);
    const { p: another, exportNo: next } = await openedPetition();
    const second = await share(another, next);
    await asAuthor("DELETE", `${p.petitionId}/shared`);
    await asAuthor("DELETE", `${another.petitionId}/shared`);
    await expect(
      sweepSharedLists(dependencies.context, {
        ...files,
        async delete(name) {
          if (name.startsWith(first.fileId)) throw new Error("temporary delete failure");
          await files.delete(name);
        },
      }),
    ).rejects.toThrow("cleanup incomplete");
    expect(storedOf(first.fileId)).toHaveLength(1);
    expect(storedOf(second.fileId)).toEqual([]);
    await sweepSharedLists(dependencies.context, files);
    expect(storedOf(first.fileId)).toEqual([]);
  });

  it("keeps one unfinished upload per petition: a new one drops the other, whatever its opening", async () => {
    const { p, exportNo } = await openedPetition();
    const first = { exportNo, fileId: newFileId() };
    await start(p, first);
    const { exportNo: next } = await retrieve(h, author, p);
    await start(p, { ...first, exportNo: next, fileId: newFileId() });
    expect(await errorOf(await start(p, first))).toBe("export-not-current");
    await expect(
      h.context.storage.insertSharedList({
        ...first,
        fileId: newFileId(),
        allowedBytes: 50_000,
        petitionId: p.petitionId,
        expiresOn: "2030-01-01",
        authorLink: null,
      }),
    ).rejects.toThrow();
  });

  it("hands the recipient's page the press's proof of work with the link's facts: solved, the press passes; gone stale, it is refused with a fresh one", async () => {
    const { p, exportNo } = await openedPetition();
    const { fileId } = await share(p, exportNo);
    const { config } = dependencies.context;
    const working = createApp({
      ...dependencies,
      context: {
        ...dependencies.context,
        config: { ...config, rateLimits: { ...config.rateLimits, proofOfWorkBits: 2 } },
      },
    });
    const pressWith = (work: string) =>
      working.request(`/api/shared/${fileId}/download`, {
        method: "POST",
        headers: { origin: config.site.origin, "x-work": work },
      });
    const solvedFacts = async () => {
      const { challenge } = (await (await working.request(`/api/shared/${fileId}`)).json()) as { challenge: string };
      return `${challenge}.${await solveWork(challenge)}`;
    };
    expect((await pressWith(await solvedFacts())).status).toBe(200);
    const stale = await solvedFacts();
    h.clock.advanceMinutes(6);
    const refused = await pressWith(stale);
    expect(await refused.json()).toMatchObject({ error: "work-needed", challenge: expect.any(String) });
  });

  it("says a link that no longer works, or that is used up, in a link's own words", async () => {
    const t = dependencies.translator(h.context.config.site.defaultLocale);
    const message = async (response: Response) => ((await response.json()) as { message: string }).message;
    expect(await message(await facts(toBase64Url(randomBytes(16))))).toBe(t.t("error.not-found.shared-list"));
    const { p, exportNo } = await openedPetition();
    const { fileId } = await share(p, exportNo);
    await press(fileId);
    await press(fileId);
    expect(await message(await press(fileId))).toBe(t.t("error.downloads-used-up"));
  });

  it("has no shared-list routes on a site without a list store", async () => {
    const { p, exportNo } = await openedPetition();
    const { sharedFiles: _none, ...context } = dependencies.context;
    const bare = createApp({ ...dependencies, context });
    const response = await bare.request(`/api/author/petitions/${p.petitionId}/shared`, {
      method: "POST",
      headers: {
        origin: h.context.config.site.origin,
        cookie: sessionCookie(dependencies, author),
        "content-type": "application/json",
      },
      body: JSON.stringify({ exportNo, fileId: newFileId(), authorLink: "x" }),
    });
    expect(response.status).toBe(404);
    expect((await bare.request(`/api/shared/${toBase64Url(randomBytes(16))}`)).status).toBe(404);
  });
});
