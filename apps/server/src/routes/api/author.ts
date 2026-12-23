// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Author endpoints under /api/author (session required): publish, lifecycle transitions,
 * the published reviewed count, and logged-before-served retrieval.
 */
import { Hono } from "hono";
import { z } from "zod";
import { fromBase64Url, fromUtf8, toBase64Url, toHex, utf8 } from "@petitions/crypto/primitives";
import {
  authorTransition,
  changePetitionUpdate,
  requestPetitionUpdateNonce,
  isUpdateAction,
  parsePublishEvidence,
  type UpdateAction,
  publicUpdates,
  confirmExport,
  fetchExport,
  type ExportCursor,
  prepareExport,
  goalsSchema,
  publishPetition,
  publishReviewedCount,
  requestLifecycleNonce,
  requestReview,
  requestGoalsNonce,
  changeGoals,
  type SecretBox,
  storedDocument,
  written,
  sharedListStatus,
} from "@petitions/core";
import { announceReport, type ServerDependencies } from "../../dependencies.ts";
import { bytes, errorResponse, readJson, requireSession, type AuthorEnvironment } from "../../http.ts";
import { listMessages } from "../../client-messages.ts";
import { sharedListAuthorRoutes } from "./shared-lists.ts";

const publishSchema = z.object({
  document: z.record(z.string(), z.unknown()),
  authorCiphertext: bytes,
  authorStatement: bytes,
  assertion: z.unknown(),
  slug: z.string().max(80),
  closesOn: z.string().max(10),
  goals: goalsSchema,
  privateKeyWraps: written.petition.privateKeyWraps,
});
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const transitionSchema = z.object({
  transition: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("extend"), closesOn: day }),
    z.object({ kind: z.literal("reopen"), closesOn: day }),
    z.object({ kind: z.literal("close") }),
    z.object({
      kind: z.literal("recordDelivery"),
      deliveredOn: day,
      admittedOn: day.nullable(),
    }),
  ]),
  nonce: bytes,
  assertion: z.unknown(),
});
const reviewedSchema = written.petition.reviewedCount.extend({ nonce: bytes, assertion: z.unknown() }).strict();
const exportSchema = z.object({
  kind: z.enum(["full", "supplementary"]),
  exportNo: z.number().int().min(1),
  nonce: bytes,
  assertion: z.unknown(),
});
const submissionCursor = z.object({ seq: z.coerce.number().int().nonnegative(), id: z.uuid() });
const noticeCursor = z.object({ day: z.iso.date(), id: z.guid() });
const sealedCursor = z.base64url().max(128);
const noticeCursorContext = (token: string) => `export-notice-cursor:${token}`;

/** Continuation links leave a notice's internal ID inside the server's secret box. */
async function encodeExportCursor(cursor: ExportCursor, token: string, box: SecretBox): Promise<string> {
  if ("submissions" in cursor) return `${cursor.submissions.seq}.${cursor.submissions.id}`;
  const { day, id } = cursor.notices;
  const sealed = await box.seal(utf8(`${day}.${id}`), noticeCursorContext(token));
  return `notices.${toBase64Url(sealed)}`;
}

async function decodeExportCursor(after: string, token: string, box: SecretBox): Promise<ExportCursor | undefined> {
  const [position, value] = after.split(".", 2);
  if (position !== "notices") {
    const submissions = submissionCursor.safeParse({ seq: position, id: value }).data;
    return submissions && { submissions };
  }
  const sealed = sealedCursor.safeParse(value).data;
  if (!sealed) return undefined;
  try {
    const [day, id] = fromUtf8(await box.open(fromBase64Url(sealed), noticeCursorContext(token))).split(".");
    const notices = noticeCursor.safeParse({ day, id }).data;
    return notices && { notices };
  } catch {
    return undefined;
  }
}

export function authorRoutes(dependencies: ServerDependencies): Hono<AuthorEnvironment> {
  const app = new Hono<AuthorEnvironment>();
  const { context } = dependencies;

  app.use("*", requireSession);

  /**
   * Every route on one petition acts only on the session's own: a missing petition and someone else's get the same
   * answer (which the editor reads as "not published yet"), and a signed action's passkey is the session's account's.
   */
  app.use("/petitions/:id/*", async (c, next) => {
    const petition = await context.storage.getPetition(c.req.param("id"));
    if (petition?.authorAccountId !== c.get("session").accountId) return errorResponse(c, "petition-not-found");
    c.set("petition", petition);
    await next();
  });

  app.post("/petitions", async (c) => {
    const body = await readJson(c, publishSchema);
    if (!body) return errorResponse(c, "document-invalid");
    const result = await publishPetition(context, { ...body, accountId: c.get("session").accountId });
    if (!result.ok) return errorResponse(c, result.error);
    const published = await context.storage.getPetition(result.value.petitionId);
    if (published)
      await dependencies
        .onPetitionPublished?.({ accountId: published.authorAccountId, petitionId: published.id })
        .catch(() => dependencies.alert("petition-published-hook-failed"));
    return c.json({
      petitionId: result.value.petitionId,
      slug: result.value.slug,
    });
  });

  /**
   * The author's view of moderation on their petition: each action with its
   * category, day, explanation version and the note if one was written, and their review requests.
   */
  app.get("/petitions/:id/moderation", async (c) => {
    const petition = c.get("petition");
    const actions = await context.storage.listModerationActions(petition.id);
    const requests = (await context.storage.listReports({ petitionId: petition.id })).filter((row) => row.fromAuthor);
    return c.json({
      moderation: petition.moderation,
      actions: actions.map(({ action, category, day, note, policyVersion, actor }) => ({
        action,
        category,
        day,
        note,
        policyVersion,
        automated: actor === "automated",
      })),
      reviewRequests: requests.map(({ day, status }) => ({ day, status })),
    });
  });

  /** The same answer whether or not a request was recorded: an open one already counts. */
  app.post("/petitions/:id/review-request", async (c) => {
    const body = await readJson(c, z.object({ message: written.report.details }));
    if (!body) return errorResponse(c, "request-invalid");
    const petition = c.get("petition");
    const requested = await requestReview(context, petition.id, body.message);
    if (requested.ok)
      await announceReport(dependencies, { petitionId: petition.id, fromAuthor: true, ...requested.value });
    return c.json({ ok: true });
  });

  /** What the author's list page needs that is not public: the document even while hidden, and counts. */
  app.get("/petitions/:id/author", async (c) => {
    const petition = c.get("petition");
    const retrievals = await context.storage.listRetrievals(petition.id);
    const version = await context.storage.getPetitionVersion(petition.id);
    return c.json({
      petitionId: petition.id,
      slug: petition.slug,
      state: petition.state,
      goals: petition.goals,
      versionHash: toBase64Url(petition.currentVersionHash),
      versionHashHex: toHex(petition.currentVersionHash),
      publishEvidence: version?.publishEvidence ? parsePublishEvidence(version) : null,
      privateKeyWraps: petition.privateKeyWraps,
      updates: publicUpdates(await context.storage.listPetitionChanges(petition.id)),
      canUpdate:
        !petition.moderation.hidden && !petition.moderation.removedOn && !["draft", "purged"].includes(petition.state),
      lastExportNo: retrievals.at(-1)?.exportNo ?? 0,
      document: version?.document ? (JSON.parse(version.document) as unknown) : null,
      counts: {
        // As the public sees them: the closed slots only.
        received: await context.storage.countLoggedSubmissions(petition.id),
        withdrawn: await context.storage.countWithdrawalNotices(petition.id, context.clock.now()),
      },
      sharedList: await sharedListStatus(context, petition.id),
    });
  });

  if (context.sharedFiles)
    app.route("/petitions/:id/shared", sharedListAuthorRoutes(dependencies, context.sharedFiles));

  /** The words the delivery list prints, fetched as a list opens (`listMessages`). */
  app.get("/petitions/:id/list-messages", async (c) => {
    const document = storedDocument(await context.storage.getPetitionVersion(c.get("petition").id));
    return document ? c.json(listMessages(dependencies, document)) : errorResponse(c, "petition-not-found");
  });

  app.post("/petitions/:id/updates/nonce", async (c) => {
    return c.json({ nonce: toBase64Url(await requestPetitionUpdateNonce(context, c.req.param("id"))) });
  });
  app.post("/petitions/:id/updates", async (c) => {
    const body = await readJson(
      c,
      z.object({ action: z.custom<UpdateAction>(isUpdateAction), nonce: bytes, assertion: z.unknown() }),
    );
    if (!body) return errorResponse(c, "request-invalid");
    const result = await changePetitionUpdate(context, c.req.param("id"), body.action, body.nonce, body.assertion);
    return result.ok ? c.json({ ok: true }) : errorResponse(c, result.error, { of: "update" });
  });

  app.post("/petitions/:id/goals/nonce", async (c) => {
    return c.json({ nonce: toBase64Url(await requestGoalsNonce(context, c.req.param("id"))) });
  });
  app.post("/petitions/:id/goals", async (c) => {
    const body = await readJson(c, z.object({ goals: goalsSchema, nonce: bytes, assertion: z.unknown() }));
    if (!body) return errorResponse(c, "request-invalid");
    const result = await changeGoals(context, c.req.param("id"), body.goals, body.nonce, body.assertion);
    return result.ok ? c.json({ goals: result.value }) : errorResponse(c, result.error, { of: "goals" });
  });

  app.post("/petitions/:id/lifecycle/nonce", async (c) => {
    return c.json({ nonce: toBase64Url(await requestLifecycleNonce(context, c.req.param("id"))) });
  });

  app.post("/petitions/:id/lifecycle", async (c) => {
    const body = await readJson(c, transitionSchema);
    if (!body) return errorResponse(c, "transition-not-allowed");
    const result = await authorTransition(context, c.req.param("id"), body.transition, body.nonce, body.assertion);
    if (!result.ok) return errorResponse(c, result.error);
    return c.json({
      state: result.value.state,
      closesOn: result.value.closesOn,
    });
  });

  app.post("/petitions/:id/reviewed-count", async (c) => {
    const body = await readJson(c, reviewedSchema);
    if (!body) return errorResponse(c, "invalid-count");
    const result = await publishReviewedCount(
      context,
      c.req.param("id"),
      { count: body.count },
      body.nonce,
      body.assertion,
    );
    if (!result.ok) return errorResponse(c, result.error, { of: "reviewed-count" });
    return c.json({ ok: true });
  });

  app.post("/petitions/:id/export/prepare", async (c) => {
    const result = await prepareExport(context, c.get("session").accountId, c.req.param("id"));
    if (!result.ok) return errorResponse(c, result.error);
    return c.json({
      exportNo: result.value.exportNo,
      nonce: toBase64Url(result.value.nonce),
      versionHash: toBase64Url(result.value.versionHash),
    });
  });

  app.post("/petitions/:id/export", async (c) => {
    const body = await readJson(c, exportSchema);
    if (!body) return errorResponse(c, "assertion-invalid");
    const result = await confirmExport(context, {
      petitionId: c.req.param("id"),
      ...body,
    });
    if (!result.ok) return errorResponse(c, result.error);
    return c.json(result.value);
  });

  // The list a page at a time: each answer links to the next page, starting after its last row.
  app.get("/exports/:token", async (c) => {
    const token = c.req.param("token");
    const after = c.req.query("after");
    const cursor = after === undefined ? undefined : await decodeExportCursor(after, token, context.secretBox);
    if (after !== undefined && !cursor) return errorResponse(c, "request-invalid");
    const result = await fetchExport(context, token, c.get("session").accountId, cursor);
    if (!result.ok) return errorResponse(c, result.error);
    const { petitionId, exportNo, kind, notices, submissions, next } = result.value;
    return c.json({
      petitionId,
      exportNo,
      kind,
      notices: notices.map((row) => ({
        sealedStatement: toBase64Url(row.sealedStatement),
        exportNo: row.exportNo,
        receivedDay: row.receivedDay,
      })),
      submissions: submissions.map((row) => ({
        ciphertext: toBase64Url(row.ciphertext),
        sealedStatement: toBase64Url(row.sealedStatement),
        exportNo: row.exportNo,
        receivedDay: row.receivedDay,
      })),
      next: next ? `${c.req.path}?after=${await encodeExportCursor(next, token, context.secretBox)}` : null,
    });
  });

  return app;
}
