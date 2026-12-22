// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The laid-out list on the page (views/author.ts): the offer to download its PDF, and one page previewed at a time,
 * drawn by the worker only when the author asks for it.
 */
import type { Translator } from "@petitions/core/i18n";
import { errorMessage } from "../site/api.ts";
import { beginLatestRequest, byId, element, hide, show, status } from "../site/dom.ts";

/**
 * Shows the download and the preview; returns the function that takes them away. `download` draws and saves the file,
 * saying how that ended; attention then comes back to the button.
 */
export function mountRasterOutput(options: {
  t: Translator;
  filename: string;
  pageCount: number;
  preview(page: number): Promise<Blob>;
  download(): Promise<unknown>;
}): () => void {
  const { t, filename, pageCount } = options;
  const parts = [byId("list-file"), byId("pages")];
  const download = byId<HTMLButtonElement>("download-pdf");
  const savePage = byId<HTMLAnchorElement>("download-page");
  const pageLabel = byId("preview-page-label");
  const previous = byId<HTMLButtonElement>("previous-page");
  const next = byId<HTMLButtonElement>("next-page");
  const image = element("img", { id: "raster-preview", decoding: "async" });
  /** Ends this list's hold on the page's buttons. */
  const mounted = new AbortController();
  let previewUrl = "";
  let shown = 0;
  const preview = (index: number) => {
    shown = index;
    previous.disabled = index === 0;
    next.disabled = index === pageCount - 1;
    const latest = beginLatestRequest(image);
    options.preview(index).then(
      (png) => {
        if (!latest()) return;
        URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(png);
        image.src = previewUrl;
        image.alt = t.t("delivery.page", { page: index + 1, total: pageCount });
        pageLabel.textContent = t.t("delivery.pageOf", { page: index + 1, total: pageCount });
        savePage.href = previewUrl;
        savePage.download = `${filename}-${index + 1}.png`;
      },
      (error: unknown) => {
        if (latest()) status(errorMessage(error, t), "error");
      },
    );
  };
  const onClick = (button: HTMLElement, work: () => void) =>
    button.addEventListener("click", work, { signal: mounted.signal });
  onClick(previous, () => {
    if (shown > 0) preview(shown - 1);
  });
  onClick(next, () => {
    if (shown + 1 < pageCount) preview(shown + 1);
  });
  onClick(download, () => void options.download().finally(() => download.focus()));
  savePage.before(image);
  parts.forEach((part) => show(part));
  preview(0);
  return () => {
    // A preview still on its way is not shown.
    beginLatestRequest(image);
    URL.revokeObjectURL(previewUrl);
    mounted.abort();
    image.remove();
    parts.forEach(hide);
  };
}
