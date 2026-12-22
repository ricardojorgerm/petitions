// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The delivery-list worker logic: opens sealed rows and notices with the petition key, draws list pages from them, and
 * wipes plaintext when the list is closed. The page receives the list's PDF, page previews and counts only, never names
 * or document numbers.
 * The worker's code is a module per subject (render-core/); this entry is what the worker and the tests import.
 */
import type { RequestOf } from "./messaging.ts";
import type { OpenRequest, OpenResult } from "./render-core/open.ts";
import type { LayoutRequest, LayoutResult } from "./render-core/pages.ts";

export {
  Cancelled,
  ListRefused,
  cancel,
  type CanvasFactory,
  type ProofCheck,
  type Surface,
} from "./render-core/jobs.ts";
export { openRows, useProofCheck, type OpenRequest, type OpenResult } from "./render-core/open.ts";
export { drawFilePage, layoutPages, previewPage, type LayoutRequest, type LayoutResult } from "./render-core/pages.ts";

/** What the render worker does (`cancel` is a signal, not an operation: it has no answer). */
export interface RenderOperations {
  open: { request: Omit<OpenRequest, "type">; result: OpenResult };
  layout: { request: Omit<LayoutRequest, "type">; result: LayoutResult };
  /** A page of the list last laid out, as a PNG: `page` counts from 0. */
  preview: { request: { page: number }; result: Blob };
  /** A page of the list last laid out, as its PDF's next bytes (`drawFilePage`). */
  draw: { request: { page: number }; result: Blob };
}
export type RenderMessage = RequestOf<RenderOperations>;
/** What the page sends the worker: a request with its id, or the cancel signal. */
export type RenderEnvelope = { id: number } & (RenderMessage | { type: "cancel" });
/** The worker's answer: the result, an error, or that the job was cancelled. */
export type RenderReply =
  | { id: number; kind: "result"; result: RenderOperations[keyof RenderOperations]["result"] }
  | { id: number; kind: "error"; code: string }
  | { id: number; kind: "cancelled" };
