// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { Asset } from "@petitions/rendering";
import { siteFetch } from "./site-fetch.ts";

export interface CheckedWorker {
  /** Rejects when the message cannot be sent, or the worker did not start. */
  send(message: unknown, transfer?: Transferable[]): Promise<void>;
  end(): void;
}

/**
 * Starts a Web Worker from a build file's bytes, which the browser checks against the file's hash (`new Worker` takes
 * no hash): bytes that differ never run. `stopped` is called when it does not start, as on a site with no build, or
 * fails once running.
 */
export function checkedWorker<Reply>(
  asset: Asset | null | undefined,
  reply: (reply: Reply) => void,
  stopped: () => void,
): CheckedWorker {
  let url = "";
  // Not before the worker has read it: a browser may read the address after `new Worker` returns.
  const release = () => URL.revokeObjectURL(url);
  const started = (async () => {
    if (!asset) throw new Error();
    const checked = await siteFetch(`/static/build/${asset.file}`, { integrity: asset.integrity });
    url = URL.createObjectURL(await checked.blob());
    const worker = new Worker(url);
    worker.onerror = worker.onmessageerror = () => stopped();
    worker.onmessage = (event: MessageEvent<Reply>) => {
      release();
      reply(event.data);
    };
    return worker;
  })();
  started.catch(() => stopped());
  return {
    send: async (message, transfer = []) => (await started).postMessage(message, transfer),
    end() {
      stopped = () => undefined;
      void started.then((worker) => worker.terminate(), stopped).then(release);
    },
  };
}
