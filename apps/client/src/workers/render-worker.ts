// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** The delivery-list Web Worker: plaintext signer data exists only here and leaves as images (a PDF and previews). */
import {
  Cancelled,
  cancel,
  drawFilePage,
  layoutPages,
  ListRefused,
  openRows,
  previewPage,
  type CanvasFactory,
  type RenderEnvelope,
  type RenderReply,
} from "./render-core.ts";
import { verifyMembershipProof } from "@petitions/crypto/semaphore";
import { useProofCheck } from "./render-core.ts";

// Withdrawal proofs are checked here, beside the plaintext; the verifier loads only in this worker.
useProofCheck(async (proof, expected) => (await verifyMembershipProof(proof, expected)) !== undefined);

const scope = self as unknown as DedicatedWorkerGlobalScope;
const reply = (message: RenderReply) => scope.postMessage(message);

const offscreen: CanvasFactory = {
  create(width, height) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d")!;
    return {
      context,
      pixels: () => context.getImageData(0, 0, width, height),
      toPng: () => canvas.convertToBlob({ type: "image/png" }),
    };
  },
};

scope.onmessage = async (event: MessageEvent<RenderEnvelope>) => {
  const message = event.data;
  if (message.type === "cancel") {
    cancel();
    return;
  }
  const { id } = message;
  try {
    switch (message.type) {
      case "open":
        return reply({ id, kind: "result", result: await openRows(message, offscreen) });
      case "layout":
        return reply({ id, kind: "result", result: await layoutPages(message, offscreen) });
      case "preview":
        return reply({ id, kind: "result", result: await previewPage(message.page) });
      case "draw":
        return reply({ id, kind: "result", result: await drawFilePage(message.page) });
      default:
        return message satisfies never;
    }
  } catch (error) {
    if (error instanceof Cancelled) reply({ id, kind: "cancelled" });
    else reply({ id, kind: "error", code: error instanceof ListRefused ? error.code : "generic" });
  }
};
