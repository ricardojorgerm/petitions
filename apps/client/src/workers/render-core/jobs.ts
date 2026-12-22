// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The render worker's shared state and how its jobs run: numbering, cancel, checkpoints and closing the list. */
import type { Translator } from "@petitions/core/i18n";
import type { FieldDefinition, Signer } from "@petitions/core/field-model";
import type { ProofExpectations } from "@petitions/crypto/semaphore";
import type { SemaphoreProof } from "@petitions/crypto/semaphore-identity";
import type { Context2D } from "../../delivery/draw.ts";
import type { PageSize } from "../../delivery/paper.ts";
import type { PagePixels, RasterPdf, RasterPdfMetadata } from "../../delivery/raster-pdf.ts";
import type { SetAsideReason } from "../../delivery/record-shape.ts";

export interface Surface {
  context: Context2D;
  /** What is drawn now, as pixels. */
  pixels(): PagePixels;
  /** What is drawn now, as a PNG. */
  toPng(): Promise<Blob>;
}

export interface CanvasFactory {
  create(width: number, height: number): Surface;
}

/** Thrown between chunks once the author cancels. */
export class Cancelled extends Error {}

/** A list the worker will not open, named by a code the page explains in plain words (`error.<code>`). */
export class ListRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** An opened signature. */
export interface OpenedRow {
  /** H(ciphertext), hex. */
  ciphertextHash: string;
  /**
   * What a withdrawal names: `member:` and the nullifier, `guest:` and the guest tag, or `author:` and the author's
   * nullifier, which no withdrawal names.
   */
  handle: string;
  /** Who signed, as checked against evidence the row's statement does not supply. */
  signer: Signer;
  fields: Record<string, unknown>;
}

/**
 * A row of the list, one per distinct record in the order the site served them. A withdrawn row's values only set its
 * height; a row not counted keeps its values, if it had readable ones, for its height too.
 */
export type ListRow =
  | { state: "counted"; fields: Record<string, unknown> }
  | { state: "withdrawn"; fields: Record<string, unknown> }
  | { state: "not-counted"; ciphertextHash: string; reason: SetAsideReason; fields?: Record<string, unknown> };

/** The list that is open until the author closes it. */
export interface OpenedList {
  unreadableNotices: number;
  uncheckedNotices: number;
  rows: ListRow[];
  authorFirst: boolean;
  fields: FieldDefinition[];
  t: Translator;
  petitionId: string;
  exportNo: number;
}

/**
 * The list last laid out, kept until another is or the list is closed: each page's size and drawing, and the PDF its
 * pages are being drawn into.
 */
export interface DrawnList {
  pages: { size: PageSize; draw(context: Context2D): void }[];
  canvas: CanvasFactory;
  /** One canvas per page size, reused: memory stays at one page whatever the list's length. */
  surfaces: Map<PageSize, Surface>;
  metadata: RasterPdfMetadata;
  file: RasterPdf;
}

/** Checks a Semaphore proof against its expected message, scope and depth. */
export type ProofCheck = (proof: SemaphoreProof, expected: ProofExpectations) => Promise<boolean>;

/**
 * What the worker holds between requests: the open list and the list drawn from it, the job counter, how withdrawal proofs are checked, and the
 * canvas for measuring text recorded for later pages. Jobs are numbered as they start and the page runs one at a time,
 * so the newest job is the running one: a cancel names it, its checkpoints compare against it, a cancel arriving after
 * its job ended stops nothing, and a new job never inherits it.
 */
export const renderState: {
  opened: OpenedList | undefined;
  drawn: DrawnList | undefined;
  newestJob: number;
  running: number;
  cancelledJob: number;
  proofCheck: ProofCheck | undefined;
  measuringContext: Context2D | undefined;
  measuringFactory: CanvasFactory | undefined;
} = {
  opened: undefined,
  drawn: undefined,
  newestJob: 0,
  running: 0,
  cancelledJob: 0,
  proofCheck: undefined,
  measuringContext: undefined,
  measuringFactory: undefined,
};

export async function asJob<T>(work: () => Promise<T>): Promise<T> {
  const job = ++renderState.newestJob;
  renderState.running++;
  try {
    return await work();
  } finally {
    renderState.running--;
    if (renderState.cancelledJob === job) renderState.cancelledJob = 0;
  }
}

/** Asks the running job to stop at its next chunk or page; with none running, does nothing. */
export function cancel(): void {
  if (renderState.running > 0) renderState.cancelledJob = renderState.newestJob;
}

/** Throws `Cancelled` once the newest job has been cancelled; the open list stays. Called between chunks. */
export function checkpoint(): void {
  if (renderState.cancelledJob !== 0 && renderState.cancelledJob === renderState.newestJob) {
    renderState.cancelledJob = 0;
    throw new Cancelled("cancelled");
  }
}

/** Closes the open list: its rows' values and the list drawn from them are dropped. */
export function closeRows(): void {
  renderState.drawn = undefined;
  if (!renderState.opened) return;
  for (const { fields = {} } of renderState.opened.rows) for (const key of Object.keys(fields)) fields[key] = "";
  renderState.opened = undefined;
}
