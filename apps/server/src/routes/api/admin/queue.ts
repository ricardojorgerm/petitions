// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What needs the administrator's attention and what they read to decide: the reports, the queue with the
 * automated checks' hides and their modules' lists, one petition's whole entry, the recent publications and
 * the decision log. Nothing here changes what the public sees.
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  publicUpdates,
  MODERATION_ACTIONS,
  nextModeration,
  storedDocument,
  today,
  slugFromReference,
  addDays,
  freshSession,
} from "@petitions/core";
import type { ServerDependencies } from "../../../dependencies.ts";
import { errorResponse, readJson, type AppEnvironment } from "../../../http.ts";
import { MODERATION_BATCH_MAX, REPORT_STATUSES } from "@petitions/core/constants";

const reportStatus = z.enum(REPORT_STATUSES);

/** Rows per page in the administrator's tables; under MODERATION_BATCH_MAX, so a whole page is one decision. */
const PAGE_SIZE = 25;
const parsePageIndex = (value: string | undefined) =>
  Math.min(Math.max(Math.trunc(Number(value ?? "0")) || 0, 0), 10_000);

/** The reports, the queue and what the administrator reads; mounted behind the administrator's guard. */
export function adminQueueRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;
  const { storage } = context;

  /** The queue, by state. Report text is untrusted; the page renders it as text. */
  app.get("/reports", async (c) => {
    const status = reportStatus.safeParse(c.req.query("estado") ?? "open");
    if (!status.success) return errorResponse(c, "request-invalid");
    return c.json({ reports: await storage.listReports({ status: status.data }) });
  });

  app.post("/reports/:id", async (c) => {
    const body = await readJson(c, z.object({ status: reportStatus }));
    if (!body) return errorResponse(c, "request-invalid");
    if (!freshSession(c.get("session"), dependencies.context)) return errorResponse(c, "session-stale");
    const id = z.uuid().safeParse(c.req.param("id"));
    return id.success && (await storage.setReportStatus(id.data, body.status, today(context)))
      ? c.json({ ok: true })
      : errorResponse(c, "not-found");
  });

  /**
   * One petition by link, slug or id: its state, the actions it can take, its history, its reports and a
   * preview of its text (even while hidden). Never signer records or sealed statements.
   */
  app.get("/petitions", async (c) => {
    const reference = (c.req.query("ref") ?? "").trim();
    const slug = slugFromReference(reference);
    const petition = /^[0-9a-f-]{36}$/.test(reference)
      ? await storage.getPetition(reference)
      : await storage.getPetitionBySlug(slug);
    if (!petition || petition.state === "draft") return errorResponse(c, "petition-not-found");
    const version = await storage.getPetitionVersion(petition.id);
    const document = storedDocument(version);
    const day = today(context);
    return c.json({
      id: petition.id,
      slug: petition.slug,
      state: petition.state,
      moderation: petition.moderation,
      updates: publicUpdates(await storage.listPetitionChanges(petition.id)),
      actions: MODERATION_ACTIONS.filter((action) => nextModeration(petition.moderation, action, day)),
      text: document
        ? {
            title: document.title,
            summary: document.summary,
            recipient: document.recipient.name,
            sections: document.sections,
            authorDetails: document.authorDetails ?? null,
          }
        : null,
      history: await storage.listModerationActions(petition.id).then((rows) =>
        rows.map(({ action, category, note, actor, credentialId, day, revision, policyVersion }) => ({
          action,
          category,
          note,
          actor,
          credentialId,
          day,
          revision,
          policyVersion,
        })),
      ),
      reports: await storage.listReports({ petitionId: petition.id }),
      signals: await signals(petition.id, c.get("t").locale),
    });
  });

  /** The site's decisions, newest first; automated ones are marked. */
  app.get("/log", async (c) => {
    const rows = await storage.listRecentModerationActions(200);
    return c.json({
      actions: rows.map(({ petitionId, action, category, day, actor, credentialId }) => ({
        petitionId,
        action,
        category,
        day,
        credentialId,
        automated: actor === "automated",
      })),
    });
  });

  const readSuspectedCategory = (evidence: string): string | undefined => {
    try {
      const value = (JSON.parse(evidence) as { suspected?: unknown }).suspected;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  /** What a check module found; its failure only hides the findings. */
  const signals = (petitionId: string, locale: string) =>
    dependencies
      .hook("moderation signals", dependencies.moderationChecks?.signals(petitionId, locale), [])
      .then((found) => found ?? []);

  /**
   * What needs a person: open reports, and petitions hidden by an automated check that no person has
   * decided on since. Each automated hide stays here until a person confirms, republishes or acts otherwise.
   */
  app.get("/queue", async (c) => {
    // Every automated hide still waiting, however old: the daily cap bounds how many there can be. Each is
    // loaded at once, the petitions in parallel.
    const waiting = await Promise.all(
      (await storage.listHiddenOnlyBy("automated")).map(async (petitionId) => {
        const [history, petition, version, found] = await Promise.all([
          storage.listModerationActions(petitionId),
          storage.getPetition(petitionId),
          storage.getPetitionVersion(petitionId),
          signals(petitionId, c.get("t").locale),
        ]);
        const last = history.at(-1);
        // Removed, or decided on, since it was listed: no longer waiting (and a removed one has no document).
        if (!petition || petition.moderation.removedOn || !last) return undefined;
        const document = storedDocument(version);
        return {
          id: petition.id,
          slug: petition.slug,
          title: document?.title ?? petition.slug,
          state: petition.state,
          moderation: petition.moderation,
          // The check's suspicion, kept private until a person upholds it with a reason.
          category: readSuspectedCategory(last.evidence) ?? last.category,
          day: last.day,
          signals: found,
        };
      }),
    );
    const automated = waiting.filter((row) => row !== undefined);
    return c.json({
      reports: await storage.listReports({ status: "open" }),
      // Without a check module there is nothing automated to show, and the page shows no such section.
      ...(dependencies.moderationChecks ? { automated } : {}),
      lists: await moduleLists(c.get("t").locale),
    });
  });

  /**
   * Lists a check module adds to the queue (its own titles, in the administrator's language), each item
   * with what the page needs to act on it. Absent without a module; a failing module only loses its lists.
   */
  const moduleLists = async (locale: string, pages: Record<string, number> = {}) => {
    const lists =
      (await dependencies.hook("moderation lists", dependencies.moderationChecks?.lists?.(locale), [])) ?? [];
    return Promise.all(
      lists.map(async (list) => {
        const page = pages[list.id] ?? 0;
        const slice = list.items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
        return {
          id: list.id,
          title: list.title,
          help: list.help,
          dismissible: Boolean(dependencies.moderationChecks?.dismiss),
          page,
          more: list.items.length > (page + 1) * PAGE_SIZE,
          total: list.items.length,
          items: (
            await Promise.all(
              slice.map(async (item) => {
                const petition = await storage.getPetition(item.petitionId);
                if (!petition || petition.state === "draft" || petition.moderation.removedOn) return undefined;
                const version = await storage.getPetitionVersion(petition.id);
                const document = storedDocument(version);
                return {
                  id: petition.id,
                  slug: petition.slug,
                  title: document?.title ?? petition.slug,
                  state: petition.state,
                  moderation: petition.moderation,
                  note: item.note ?? "",
                  signals: await signals(petition.id, locale),
                };
              }),
            )
          ).filter((item) => item !== undefined),
        };
      }),
    );
  };

  /** One page of one module list, for moving through a long list without reloading the queue. */
  app.get("/lists/:id", async (c) => {
    const id = c.req.param("id");
    const lists = await moduleLists(c.get("t").locale, {
      [id]: parsePageIndex(c.req.query("page")),
    });
    const list = lists.find((row) => row.id === id);
    return list ? c.json({ list }) : errorResponse(c, "not-found");
  });

  /** Takes petitions off a module's list without any decision on them (nothing public changes). */
  app.post("/lists/:id/dismiss", async (c) => {
    const body = await readJson(c, z.object({ petitionIds: z.array(z.uuid()).min(1).max(MODERATION_BATCH_MAX) }));
    if (!body || !dependencies.moderationChecks?.dismiss) return errorResponse(c, "request-invalid");
    if (!freshSession(c.get("session"), dependencies.context)) return errorResponse(c, "session-stale");
    await dependencies.moderationChecks.dismiss(c.req.param("id"), body.petitionIds);
    return c.json({ ok: true });
  });

  /** Recently published petitions with any check findings, so a person can look without waiting for a report. */
  app.get("/recent", async (c) => {
    const days = Math.min(Math.max(Math.trunc(Number(c.req.query("days") ?? "7")) || 7, 1), 90);
    const page = parsePageIndex(c.req.query("page"));
    const rows = await storage.listRecentPublications(addDays(today(context), -days), PAGE_SIZE + 1, page * PAGE_SIZE);
    const petitions = rows.slice(0, PAGE_SIZE);
    return c.json({
      page,
      more: rows.length > PAGE_SIZE,
      petitions: await Promise.all(
        petitions.map(async (petition) => ({
          id: petition.id,
          slug: petition.slug,
          title: petition.title,
          state: petition.state,
          publishedOn: petition.publishedOn,
          moderation: petition.moderation,
          signals: await signals(petition.id, c.get("t").locale),
        })),
      ),
    });
  });

  return app;
}
