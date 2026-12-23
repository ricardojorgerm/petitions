// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Public logs as JSON: the transparency log and any log it retired, and each petition's submissions log, retrievals
 * and change log.
 */
import { Hono } from "hono";
import { z } from "zod";
import { COMPLETENESS_HEADERS } from "@petitions/core/public-rules";
import { parseChangeObject, floorToSlot, storedDocument, type TransparencyRow } from "@petitions/core";
import { toHex } from "@petitions/crypto/primitives";
import type { ServerDependencies } from "../../dependencies.ts";
import { errorResponse, pageParam, type AppContext, type AppEnvironment } from "../../http.ts";
import { alreadyHeld, setCachePolicy } from "../../public-response.ts";
import { publicDocument, publicPetitionOrRefusal } from "../../public-document.ts";

export function publicRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { storage } = dependencies.context;
  app.get("/clock", (c) => {
    const { slotMinutes } = dependencies.context.settings();
    // Under split public reads: the last cutoff the published data is complete through.
    const completeThrough = dependencies.completeThrough?.();
    if (completeThrough) c.header(COMPLETENESS_HEADERS.completeThrough, completeThrough);
    return c.json({ asOf: floorToSlot(dependencies.context.clock.now(), slotMinutes).toISOString(), slotMinutes });
  });

  const publicPetition = async (c: AppContext, id: string) => publicPetitionOrRefusal(c, await storage.getPetition(id));

  app.get("/petitions/:id/document", async (c) => {
    const petition = await publicPetition(c, c.req.param("id"));
    if (petition instanceof Response) return petition;
    const version = await storage.getPetitionVersion(petition.id);
    const document = storedDocument(version);
    if (!version || !document) return errorResponse(c, "petition-not-found");
    return c.json({
      petitionId: petition.id,
      ...publicDocument(document),
      versionHash: toHex(version.versionHash),
    });
  });

  /**
   * A transparency log in fixed pages: a full page never changes; the last takes each publication as it is made,
   * mid-slot, so no cache may keep it.
   * Browsers verify the whole chain on their first signature; larger pages keep that to a few requests.
   */
  const transparencyPage = async (
    c: AppContext,
    list: (afterSeq: number, limit: number) => Promise<TransparencyRow[]>,
  ) => {
    const page = pageParam(c);
    if (page === undefined) return errorResponse(c, "request-invalid");
    const pageSize = dependencies.config.submission.logPageSize;
    const rows = await list(page * pageSize, pageSize);
    const full = rows.length === pageSize;
    if (full) setCachePolicy(c, "immutable", dependencies);
    return c.json({
      page,
      pageSize,
      next: full ? page + 1 : null,
      entries: rows.map((row) => ({
        seq: row.seq,
        day: row.day,
        kind: row.kind,
        petitionId: row.petitionId,
        payload: row.payload,
        entryHash: toHex(row.entryHash),
      })),
    });
  };
  app.get("/transparency", (c) => transparencyPage(c, (afterSeq, limit) => storage.listTransparency(afterSeq, limit)));
  /** A log a restart retired (`generation`, from 1), which the current log's first entry names. */
  app.get("/transparency/retired", (c) => {
    const generation = /^[1-9]\d{0,8}$/.exec(c.req.query("generation") ?? "");
    if (!generation) return errorResponse(c, "request-invalid");
    return transparencyPage(c, (afterSeq, limit) =>
      storage.listRetiredTransparency(Number(generation[0]), afterSeq, limit),
    );
  });

  /** A petition's submissions log in fixed pages; it grows only at slot boundaries. */
  app.get("/petitions/:id/submissions-log", async (c) => {
    const page = pageParam(c);
    const petitionId = z.uuid().safeParse(c.req.param("id"));
    if (page === undefined || !petitionId.success) return errorResponse(c, "request-invalid");
    const pageSize = dependencies.config.submission.logPageSize;
    const entries = await storage.listSubmissionsLog(petitionId.data, page * pageSize, pageSize);
    const full = entries.length === pageSize;
    if (full) setCachePolicy(c, "immutable", dependencies);
    return c.json({
      page,
      pageSize,
      entries: entries.map((entry) => ({
        seq: entry.seq,
        ciphertextHash: toHex(entry.ciphertextHash),
        entryHash: toHex(entry.entryHash),
        day: entry.day,
      })),
      // A full page may not be the end: readers continue with `next` until it is null.
      next: full ? page + 1 : null,
    });
  });

  /**
   * A history only grows (a removed update adds an entry too), so its newest number names it. Moderation can take
   * it away at any moment, so a copy is always checked here first; one the requester already has is not sent again.
   */
  app.get("/petitions/:id/retrievals", async (c) => {
    const petition = await publicPetition(c, c.req.param("id"));
    if (petition instanceof Response) return petition;
    if (alreadyHeld(c, String(await storage.lastExportNo(petition.id)))) return c.body(null, 304);
    const rows = await storage.listRetrievals(petition.id);
    return c.json({
      retrievals: rows.map((row) => ({
        exportNo: row.exportNo,
        kind: row.kind,
        day: row.day,
        submissionCount: row.submissionCount,
        comparisonCount: row.comparisonCount ?? 0,
        authorAssertion: parseChangeObject(row.authorAssertion) ?? { unavailable: true },
      })),
    });
  });

  app.get("/petitions/:id/changes", async (c) => {
    const petition = await publicPetition(c, c.req.param("id"));
    if (petition instanceof Response) return petition;
    if (alreadyHeld(c, String(await storage.lastChangeSeq(petition.id)))) return c.body(null, 304);
    const rows = await storage.listPetitionChanges(petition.id);
    return c.json({
      changes: rows.map((row) => ({
        seq: row.seq,
        day: row.day,
        kind: row.kind,
        content: parseChangeObject(row.content) ?? { unavailable: true },
        evidence: parseChangeObject(row.evidence) ?? { unavailable: true },
      })),
    });
  });

  return app;
}
