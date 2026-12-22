// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Stand-ins for the browser's Worker, which records what the page sends and answers when the test says, and for the
 * site's build as a browser fetches it.
 */
import { resolveObjectURL } from "node:buffer";
import { createHash } from "node:crypto";
import { vi } from "vitest";

export interface FakeWorkerMessage {
  id: number;
  [field: string]: unknown;
}

export class FakeWorker {
  /** Every worker made since the last reset, oldest first. */
  static readonly instances: FakeWorker[] = [];
  /** Which messages the browser would refuse to send (an uncloneable one throws a DataCloneError). */
  static refuses: (message: FakeWorkerMessage) => boolean = () => false;

  static get last(): FakeWorker | undefined {
    return FakeWorker.instances.at(-1);
  }

  static reset(): void {
    FakeWorker.instances.length = 0;
    FakeWorker.refuses = () => false;
  }

  private static waiting: ((worker: FakeWorker) => void)[] = [];
  /** The worker that is sent the next message, once it has it. */
  static nextMessage(): Promise<FakeWorker> {
    return new Promise((resolve) => FakeWorker.waiting.push(resolve));
  }

  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  sent: FakeWorkerMessage[] = [];

  /** The code it was started from, where that is a blob. */
  readonly script: Pick<Blob, "text"> | undefined;

  private readonly url: string | undefined;

  constructor(url?: string) {
    this.url = url;
    this.script = url ? resolveObjectURL(url) : undefined;
    FakeWorker.instances.push(this);
  }

  /** Whether a browser that has not read the code yet still finds it at its address. */
  get scriptStillThere(): boolean {
    return Boolean(this.url && resolveObjectURL(this.url));
  }

  postMessage(message: FakeWorkerMessage): void {
    if (FakeWorker.refuses(message)) throw new DOMException("could not clone", "DataCloneError");
    this.sent.push(message);
    for (const resolve of FakeWorker.waiting.splice(0)) resolve(this);
  }

  terminate(): void {
    this.terminated = true;
  }
}

/**
 * A site's build files, which `fetch` then answers as a browser does: bytes that differ from the hash a request asks
 * for are refused. Workers are FakeWorkers.
 */
export function stubBuild() {
  const files = new Map<string, string>();
  /** Every request made: its path, and the hash it asked the answer to have. */
  const fetched: { path: string; integrity: string | undefined }[] = [];
  const hash = (content: string) => `sha384-${createHash("sha384").update(content).digest("base64")}`;
  vi.stubGlobal("origin", "https://site.test");
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    const { pathname: path } = new URL(input);
    fetched.push({ path, integrity: init?.integrity });
    const content = files.get(path);
    if (content === undefined || (init?.integrity && init.integrity !== hash(content))) throw new TypeError("refused");
    return new Response(content, { headers: { "content-type": "text/javascript" } });
  });
  return {
    fetched,
    /** Puts a file in the build, and answers its manifest entry. */
    add(file: string, content: string) {
      files.set(`/static/build/${file}`, content);
      return { file, integrity: hash(content) };
    },
    /** What the site serves for a file from now on, whatever the manifest says. */
    serve: (file: string, content: string) => void files.set(`/static/build/${file}`, content),
  };
}
