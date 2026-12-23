// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administrator's decisions on petitions, one or several at once with one passkey prompt, and the removal of a
 * public update. Each is bound to the whole request, and an exact retry gets the recorded answer.
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  adminRequestHash,
  challengePurpose,
  changePetitionUpdate,
  err,
  requestPetitionUpdateNonce,
  issueChallenge,
  MODERATION_ACTIONS,
  MODERATION_CATEGORIES,
  MODERATION_POLICY_VERSION,
  moderatePetition,
  ok,
  signedAdminAction,
  signerStands,
  written,
  type ChallengeClaim,
  type ModerationError,
} from "@petitions/core";
import { canonicalBytes, moderationBatchChallenge, moderationNoteHash, sha256, toBase64Url } from "@petitions/crypto";
import { MODERATION_BATCH_MAX } from "@petitions/core/constants";
import type { ServerDependencies } from "../../../dependencies.ts";
import { bytes, errorResponse, readJson, type AppContext, type AppEnvironment } from "../../../http.ts";
import { sameRequest } from "./exact-retry.ts";

const batchSchema = z.object({
  action: z.enum(MODERATION_ACTIONS),
  category: z.enum(MODERATION_CATEGORIES).nullable(),
  items: z
    .array(z.object({ petitionId: z.uuid(), expectedRevision: z.number().int().min(0) }))
    .min(1)
    .max(MODERATION_BATCH_MAX)
    .refine((items) => new Set(items.map((item) => item.petitionId)).size === items.length),
  note: written.moderationAction.note,
  nonce: bytes,
  assertion: z.unknown(),
});

/** One petition's answer in a batch: its new revision, or why it was not decided. */
type BatchItemResult =
  | { petitionId: string; ok: true; revision: number }
  | { petitionId: string; ok: false; error: ModerationError | "challenge-invalid" | "not-recorded" };

/** The petition a route names, when it is a petition id at all. */
const petitionParam = (c: AppContext) => z.uuid().safeParse(c.req.param("id")).data;

/** The decisions; mounted behind the administrator's guard. */
export function adminModerationRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;
  const { storage } = context;

  app.post("/petitions/:id/updates/nonce", async (c) => {
    const petitionId = petitionParam(c);
    if (!petitionId) return errorResponse(c, "request-invalid");
    return c.json({ nonce: toBase64Url(await requestPetitionUpdateNonce(context, petitionId)) });
  });
  app.post("/petitions/:id/updates/remove", async (c) => {
    const body = await readJson(
      c,
      z.object({ seq: z.number().int().positive(), nonce: bytes, assertion: z.unknown() }),
    );
    if (!body) return errorResponse(c, "request-invalid");
    const result = await changePetitionUpdate(
      context,
      c.req.param("id"),
      { kind: "remove-update", seq: body.seq },
      body.nonce,
      body.assertion,
    );
    return result.ok ? c.json({ ok: true }) : errorResponse(c, result.error);
  });

  app.post("/moderation/batch/nonce", async (c) =>
    c.json({ nonce: toBase64Url(await issueChallenge(context, challengePurpose.moderationBatch)) }),
  );

  /**
   * One action on one or several petitions with one passkey prompt bound to the whole list. Each petition is
   * decided separately (its own checks, its own public record), so one stale or refused item does not stop the
   * others. An exact retry gets the recorded results.
   */
  app.post("/moderation/batch", async (c) => {
    const body = await readJson(c, batchSchema);
    if (!body) return errorResponse(c, "request-invalid");
    const { action, category, items, note, nonce } = body;
    const noteHash = await moderationNoteHash(note);
    const itemHashes = await Promise.all(
      items.map(async (item) => ({
        nonceHash: await sha256(canonicalBytes({ batch: toBase64Url(nonce), petitionId: item.petitionId })),
        // Each petition's decision is recorded as its own request, so a retry finds it by the same hash.
        requestHash: await adminRequestHash({
          petitionId: item.petitionId,
          action,
          category,
          policyVersion: MODERATION_POLICY_VERSION,
          expectedRevision: item.expectedRevision,
          noteHash,
        }),
      })),
    );
    const result = await signedAdminAction(context, {
      purpose: challengePurpose.moderationBatch,
      nonce,
      assertion: body.assertion,
      request: { action, items, category, policyVersion: MODERATION_POLICY_VERSION, noteHash },
      challenge: ({ action, ...content }, nonce) => moderationBatchChallenge(action, content, nonce),
      // Each petition is recorded on its own. Any item recorded for this very request shows the batch ran; an
      // item the first run refused was not recorded, and the retry says so.
      recorded: async () => {
        const recordedByItem = await Promise.all(
          itemHashes.map(async ({ nonceHash, requestHash }) =>
            sameRequest(await storage.findModerationActionByNonce(nonceHash), requestHash),
          ),
        );
        if (!recordedByItem.some(Boolean)) return undefined;
        return items.map((item, index): BatchItemResult => {
          const recorded = recordedByItem[index];
          return recorded
            ? { petitionId: item.petitionId, ok: true, revision: recorded.revision }
            : { petitionId: item.petitionId, ok: false, error: "not-recorded" };
        });
      },
      run: async ({ accountId, credentialId, evidence, claim }) => {
        // The one challenge is used up before the first petition (a used or unknown one refuses the batch); each
        // petition is then decided in its own transaction, so one refused does not undo the others.
        if (!(await claim(storage))) return err("challenge-invalid" as const);
        const batchClaim: ChallengeClaim = (transaction) =>
          signerStands(transaction, { accountId, credentialId }, "administrator");
        const results: BatchItemResult[] = [];
        for (const [index, item] of items.entries()) {
          const decided = await moderatePetition(context, {
            petitionId: item.petitionId,
            action,
            category,
            policyVersion: MODERATION_POLICY_VERSION,
            expectedRevision: item.expectedRevision,
            note,
            credentialId,
            evidence,
            ...itemHashes[index]!,
            claim: batchClaim,
          });
          results.push(
            decided.ok
              ? { petitionId: item.petitionId, ok: true, revision: decided.value.revision }
              : { petitionId: item.petitionId, ok: false, error: decided.error },
          );
        }
        return ok(results);
      },
    });
    return result.ok ? c.json({ results: result.value }) : errorResponse(c, result.error);
  });

  return app;
}
