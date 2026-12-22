// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Draws the delivery list from the open list: the cover, the table of signatures and the closing sum, laid out first
 * so the page count is known, then drawn one page at a time on request, for a preview or as the PDF's next bytes. The
 * list stays open, and the layout stays until another is laid out.
 */
import type { Translator } from "@petitions/core/i18n";
import type { FieldDefinition, IdentityDocumentValue } from "@petitions/core/field-model";
import { fieldLabelText } from "@petitions/rendering";
import { loadTextFont } from "../../views/brand-font.ts";
import { PAPER_ACCENT, PAPER_MUTED, PORTRAIT } from "../../delivery/paper.ts";
import {
  beginPage,
  decoratePage,
  drawTablePage,
  flowBlocks,
  layoutTable,
  tableFont,
  type Context2D,
  type TextBlock,
} from "../../delivery/draw.ts";
import { deflatedIndexes, RasterPdf, type RasterPdfMetadata } from "../../delivery/raster-pdf.ts";
import { asJob, renderState, type CanvasFactory, type DrawnList, type ListRow, type Surface } from "./jobs.ts";

export interface LayoutRequest {
  type: "layout";
  fieldIds?: string[];
  day: string;
  title: string;
  recipient: string;
  summary: string;
  sections: { title: string; body: string }[];
  versionHashHex: string;
  exportId: string;
  pattern: Uint8Array;
}

/** Signatures counted in the list, and its pages. */
export type LayoutResult = { printed: number; pageCount: number };

function cellText(t: Translator, field: FieldDefinition, value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "identityDocument" && typeof value === "object") {
    const documentValue = value as { type: string; number: string; typeName?: string };
    const type = field.documentTypes?.find((candidate) => candidate.id === documentValue.type);
    return `${documentValue.typeName ?? (type ? t.t(type.labelKey) : documentValue.type)} ${documentValue.number}`;
  }
  if (value === true) return "✓";
  return String(value);
}

/** A document as the list prints it: its short type and number first, so they share a line; then any other name. */
function printedDocument(t: Translator, field: FieldDefinition | undefined, values: Record<string, unknown>): string {
  const document = field && (values[field.id] as IdentityDocumentValue | undefined);
  if (!document) return "";
  const type = field.documentTypes?.find((candidate) => candidate.id === document.type);
  // A type the form lacks follows the number, so the number's line keeps its width.
  return [type && t.t(type.shortLabelKey), document.number, !type && document.type, document.typeName]
    .filter(Boolean)
    .join(" ");
}

/** What a row that is not counted prints in place of its values: a row set aside says why. */
const printedNotice = (t: Translator, row: Exclude<ListRow, { state: "counted" }>): string =>
  row.state === "withdrawn"
    ? t.t("delivery.withdrawnRow")
    : `${t.t("delivery.notCounted")}: ${t.t(`delivery.setAside.${row.reason}`)}`;

/** Lays the list out, ready for its pages to be drawn. */
export function layoutPages(request: LayoutRequest, canvas: CanvasFactory): Promise<LayoutResult> {
  return asJob(() => layoutPagesJob(request, canvas));
}

/** The list laid out last, which has page `index`. */
function laidOut(index: number): DrawnList {
  if (!renderState.drawn?.pages[index]) throw new Error("nothing drawn");
  return renderState.drawn;
}

/** Draws page `index` of the list laid out last, as a PNG for its preview. */
export async function previewPage(index: number): Promise<Blob> {
  return drawPage(laidOut(index), index).toPng();
}

/**
 * Draws page `index` of the list laid out last as the PDF's next bytes. Its file is drawn in page order: page 0's
 * bytes start a new one, and the last page's end it.
 */
export function drawFilePage(index: number): Promise<Blob> {
  return asJob(async () => {
    const list = laidOut(index);
    if (index === 0) list.file = new RasterPdf();
    const pixels = drawPage(list, index).pixels();
    const page = list.file.page(pixels.width, pixels.height, await deflatedIndexes(pixels));
    return index === list.pages.length - 1 ? new Blob([page, list.file.finish(list.metadata)]) : page;
  });
}

function drawPage(list: DrawnList, index: number): Surface {
  const { size, draw } = list.pages[index]!;
  let surface = list.surfaces.get(size);
  if (!surface) {
    surface = list.canvas.create(size.width, size.height);
    list.surfaces.set(size, surface);
  }
  beginPage(surface.context, size);
  draw(surface.context);
  return surface;
}

async function layoutPagesJob(request: LayoutRequest, canvas: CanvasFactory): Promise<LayoutResult> {
  renderState.drawn = undefined;
  if (!renderState.opened) throw new Error("nothing opened");
  const { t, fields: allFields, petitionId, exportNo } = renderState.opened;
  const fields =
    request.fieldIds === undefined ? allFields : allFields.filter((field) => request.fieldIds!.includes(field.id));
  if (
    !fields.length ||
    (request.fieldIds &&
      (new Set(request.fieldIds).size !== request.fieldIds.length || fields.length !== request.fieldIds.length))
  )
    throw new Error("fields not in the list");
  const { rows } = renderState.opened;
  const count = (state: ListRow["state"]) => rows.filter((row) => row.state === state).length;
  const printed = count("counted");

  const coverBlocks: TextBlock[] = [
    { text: t.t("delivery.cover.kind"), size: 24, bold: true, color: PAPER_ACCENT, gapAfter: 14 },
    { text: request.title, size: 48, bold: true, gapAfter: 26 },
    {
      text: t.t("delivery.cover.recipient", { recipient: request.recipient }),
      size: 28,
      color: PAPER_MUTED,
      gapAfter: 32,
    },
    { text: request.summary, size: 30, gapAfter: 30 },
    ...request.sections.flatMap((section) => [
      { text: section.title, size: 32, bold: true, color: PAPER_ACCENT, keepWithNext: true, gapAfter: 12 },
      { text: section.body.replace(/\*\*?|\[|\]\([^)]*\)/g, ""), size: 28, gapAfter: 28 },
    ]),
    { text: t.t("delivery.cover.included", { count: printed }), size: 30, bold: true, gapAfter: 14 },
    ...(renderState.opened.authorFirst ? [{ text: t.t("delivery.cover.authorFirst"), size: 24, gapAfter: 20 }] : []),
    {
      text: t.t("delivery.cover.versionHash", { code: request.versionHashHex }),
      size: 18,
      color: PAPER_MUTED,
      gapAfter: 20,
    },
  ];
  const total = t.t("delivery.total", {
    rows: rows.length,
    withdrawn: count("withdrawn"),
    notCounted: count("not-counted"),
    count: printed,
  });

  await loadTextFont();
  // Layout first: every value in full, rows never split, and the page count known.
  const measureSurface = canvas.create(10, 10);
  tableFont(measureSurface.context, true);
  const name = fields.find((field) => field.type === "personName");
  const document = fields.find((field) => field.type === "identityDocument");
  const details = fields.filter((field) => field !== name && field !== document);
  const layout = layoutTable(
    {
      number: t.t("delivery.number"),
      name: name ? fieldLabelText(t, name) : "",
      document: document ? fieldLabelText(t, document) : "",
      details: details.map((field) => ({ label: fieldLabelText(t, field), type: field.type })),
      documentTypes: (document?.documentTypes ?? []).map((type) => t.t(type.shortLabelKey)),
    },
    rows.map((row, index) => {
      const values = row.fields ?? {};
      return {
        number: index + 1,
        name: name ? cellText(t, name, values[name.id]) : "",
        document: printedDocument(t, document, values),
        details: details.map((field) => cellText(t, field, values[field.id])),
        ...(row.state !== "counted" && { notice: printedNotice(t, row) }),
      };
    }),
    (text) => measureSurface.context.measureText(text).width,
  );
  const heading = t.t("delivery.cover.signatures");
  const pages = [
    ...flowedPages(coverBlocks),
    ...layout.pages.map((page) => ({
      size: layout.size,
      draw: (context: Context2D) => drawTablePage(context, heading, layout, page),
    })),
    ...flowedPages([{ text: total, size: 28, bold: true }]),
  ];
  const footerText = t.t("delivery.footer", { number: exportNo, day: t.day(request.day) });
  const metadata: RasterPdfMetadata = {
    petitionId,
    versionHash: request.versionHashHex,
    exportNo,
    day: request.day,
    fieldIds: fields.map((field) => field.id),
  };
  renderState.drawn = {
    canvas,
    surfaces: new Map(),
    metadata,
    file: new RasterPdf(),
    pages: pages.map(({ size, draw }, index) => ({
      size,
      draw: (context: Context2D) => {
        draw(context);
        const pageLabel = t.t("delivery.page", { page: index + 1, total: pages.length });
        decoratePage(context, { footerText, pageLabel, exportId: request.exportId, pattern: request.pattern }, size);
      },
    })),
  };
  return { printed, pageCount: pages.length };
}

/** Text blocks flowed across portrait pages, each page a list of drawing steps replayed when it is drawn. */
function flowedPages(blocks: TextBlock[]): DrawnList["pages"] {
  const pages: DrawnList["pages"] = [];
  flowBlocks(blocks, () => {
    const steps: ((context: Context2D) => void)[] = [];
    pages.push({ size: PORTRAIT, draw: (context) => steps.forEach((step) => step(context)) });
    return recorder(steps);
  });
  return pages;
}

/**
 * A stand-in context that records drawing calls for later replay, so text can be laid out across
 * pages without keeping a canvas per page. Only what flowBlocks uses is recorded.
 */
function recorder(steps: ((context: Context2D) => void)[]): Context2D {
  let font = "";
  const target = {
    get font() {
      return font;
    },
    set font(value: string) {
      font = value;
      steps.push((context) => (context.font = value));
    },
    set fillStyle(value: string) {
      steps.push((context) => (context.fillStyle = value));
    },
    fillText(text: string, x: number, y: number) {
      steps.push((context) => context.fillText(text, x, y));
    },
    measureText(text: string) {
      const context = measuring();
      context.font = font;
      return context.measureText(text);
    },
  };
  return target as unknown as Context2D;
}

function measuring(): Context2D {
  renderState.measuringContext ??= renderState.measuringFactory!.create(10, 10).context;
  return renderState.measuringContext;
}
