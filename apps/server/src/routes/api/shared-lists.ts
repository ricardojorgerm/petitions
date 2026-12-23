// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Delivery lists shared as a link, mounted only when the site has a list store: the
 * author's upload, extension and deletion below their petition, and the recipient's reads below /api/shared.
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  Busy,
  checkSharedListPart,
  completeSharedList,
  deleteSharedList,
  extendSharedList,
  pressSharedListDownload,
  sharedListFacts,
  sharedListPart,
  sharedListStatus,
  startSharedList,
  storeSharedListPart,
  type ErrorCode,
  type SharedFiles,
} from "@petitions/core";
import type { ServerDependencies } from "../../dependencies.ts";
import { workChallenge } from "../../security/form-work.ts";
import { inTurns } from "@petitions/core/turns";
import {
  errorResponse,
  rateLimit,
  readJson,
  type AppContext,
  type AppEnvironment,
  type AuthorEnvironment,
} from "../../http.ts";

const UPLOADS_AT_ONCE = 4;
const PART_TIMEOUT_MS = 4 * 60_000;
const PART_IDLE_MS = 30_000;

const fileId = z.string().regex(/^[\w-]{22}$/);
const partNumber = z.coerce.number().int().min(1);
const startSchema = z.object({
  exportNo: z.number().int().min(1),
  fileId,
  authorLink: z.string().regex(/^[\w-]{1,512}$/),
});
const completeSchema = z.object({ fileId, bytes: z.number().int().min(1) });

/** Read the declared part into one buffer, throwing `Busy` on idle/deadline timeouts. */
async function readPart(request: Request, length: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const { body, signal } = request;
  if (!body || signal.aborted) return undefined;
  const reader = body.getReader();
  const bytes = new Uint8Array(length);
  let offset = 0;
  let reason: "stopped" | "timeout" | undefined;
  const stop = (why: "stopped" | "timeout" = "stopped") => {
    reason ??= why;
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => stop("stopped");
  const onTimeout = () => stop("timeout");
  const idle = setTimeout(onTimeout, PART_IDLE_MS);
  const deadline = setTimeout(onTimeout, PART_TIMEOUT_MS);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (reason === "timeout") throw new Busy();
      if (reason || signal.aborted) return undefined;
      if (done) return offset === length ? bytes : undefined;
      if (value.length > length - offset) return undefined;
      bytes.set(value, offset);
      offset += value.length;
      idle.refresh();
    }
  } catch (error) {
    if (error instanceof Busy || reason === "timeout") throw new Busy();
    return undefined;
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
    stop();
    reader.releaseLock();
  }
}

/** The author's side, below `/petitions/:id/shared`: always the session's own petition (`routes/api/author.ts`). */
export function sharedListAuthorRoutes(dependencies: ServerDependencies, files: SharedFiles): Hono<AuthorEnvironment> {
  const app = new Hono<AuthorEnvironment>();
  const { context } = dependencies;
  const status = async (petitionId: string) => ({ sharedList: await sharedListStatus(context, petitionId) });
  const uploadTurn = inTurns(UPLOADS_AT_ONCE, UPLOADS_AT_ONCE);
  const uploading = new Set<string>();

  app.post("/", async (c) => {
    const body = await readJson(c, startSchema);
    if (!body) return errorResponse(c, "request-invalid");
    const result = await startSharedList(context, c.get("petition").id, body);
    return result.ok ? c.json({ ok: true }) : errorResponse(c, result.error);
  });

  app.put("/parts/:n", async (c) => {
    const n = partNumber.safeParse(c.req.param("n"));
    const id = fileId.safeParse(c.req.query("fileId"));
    if (!n.success || !id.success) return errorResponse(c, "request-invalid");
    const part = { petitionId: c.get("petition").id, fileId: id.data, number: n.data, length: c.get("partBytes") };
    const checked = await checkSharedListPart(context, part);
    if (!checked.ok) return errorResponse(c, checked.error);
    if (checked.value === "stored") return c.json({ ok: true });

    const { accountId } = c.get("session");
    if (uploading.has(accountId)) throw new Busy();
    uploading.add(accountId);
    try {
      return await uploadTurn(async () => {
        const bytes = await readPart(c.req.raw, part.length);
        if (!bytes) return errorResponse(c, "request-invalid");
        const result = await storeSharedListPart(context, files, part, bytes);
        return result.ok ? c.json({ ok: true }) : errorResponse(c, result.error);
      }, c.req.raw.signal);
    } finally {
      uploading.delete(accountId);
    }
  });

  app.post("/complete", async (c) => {
    const body = await readJson(c, completeSchema);
    if (!body) return errorResponse(c, "request-invalid");
    const result = await completeSharedList(context, c.get("petition").id, body);
    return result.ok ? c.json(await status(c.get("petition").id)) : errorResponse(c, result.error);
  });

  app.post("/extend", async (c) => {
    const result = await extendSharedList(context, c.get("petition").id);
    return result.ok ? c.json(await status(c.get("petition").id)) : errorResponse(c, result.error);
  });

  app.delete("/", async (c) => {
    await deleteSharedList(context, c.get("petition").id);
    return c.json(await status(c.get("petition").id));
  });

  return app;
}

/**
 * The recipient's side, below `/shared`: one answer, "not found", for a link unknown, expired or deleted. Refusals
 * are said in a link's own words where it has them (`error.<code>.shared-list`).
 */
export function sharedListRoutes(dependencies: ServerDependencies, files: SharedFiles): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;
  const refuse = (c: AppContext, code: ErrorCode) => errorResponse(c, code, { of: "shared-list" });

  app.get("/shared/:fileId", async (c) => {
    const id = fileId.safeParse(c.req.param("fileId"));
    const result = id.success ? await sharedListFacts(context, id.data) : undefined;
    if (!result?.ok) return refuse(c, "not-found");
    // With the press's challenge, so the recipient's page solves it before the press.
    return c.json({ ...result.value, challenge: await workChallenge(dependencies, `${c.req.path}/download`) });
  });

  app.post("/shared/:fileId/download", async (c) => {
    const id = fileId.safeParse(c.req.param("fileId"));
    if (!id.success) return refuse(c, "not-found");
    const result = await pressSharedListDownload(context, id.data);
    return result.ok ? c.json(result.value) : refuse(c, result.error);
  });

  app.get("/shared/:fileId/parts/:n", async (c) => {
    // Fetched by this site's own recipient page only: never a navigation, nor another site.
    if (c.req.header("sec-fetch-site") !== "same-origin" || c.req.header("sec-fetch-dest") !== "empty")
      return refuse(c, "origin-invalid");
    const id = fileId.safeParse(c.req.param("fileId"));
    const n = partNumber.safeParse(c.req.param("n"));
    if (!id.success || !n.success) return refuse(c, "not-found");
    const token = c.req.header("x-list-token") ?? "";
    const result = await sharedListPart(context, id.data, n.data, token);
    if (!result.ok) return refuse(c, result.error);
    const head = c.req.method === "HEAD";
    if (!head) {
      const verdict = rateLimit(c, dependencies, "download-token", {}, { key: token });
      if (!verdict.ok) return refuse(c, verdict.error);
    }
    const body = head ? null : await files.get(result.value.name);
    if (body === undefined) return refuse(c, "not-found");
    c.header("content-type", "application/octet-stream");
    c.header("content-disposition", "attachment");
    c.header("content-length", String(result.value.length));
    return body === null ? c.body(null) : c.body(body);
  });

  return app;
}
