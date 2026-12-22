// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * @petitions/adapter-s3 — the list store (`SharedFiles`) on an S3-style service, through signed requests
 * (aws4fetch): one object per name, in one bucket, at a path-style address, so a store on an internal name works.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { AwsClient } from "aws4fetch";
import { Busy, type SharedFiles } from "@petitions/core";

/** Where the store is, and the key the site signs its requests with. */
export interface S3Location {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The store's region, when its address does not say it. */
  region?: string;
}

/** An S3 bucket's name: 3 to 63 lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit. */
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** Time for the store to answer, including retries, or to make progress while a read is pending. */
const ANSWER_MILLISECONDS = 30_000;
const DOWNLOAD_MILLISECONDS = 5 * 60_000;
const RETRIES = 2;

/** `http(s)://<key id>:<secret>@<host>[:port]/<bucket>[?region=<region>]` as a location; nothing for any other form. */
export function parseS3Url(text: string): S3Location | undefined {
  const url = URL.parse(text);
  if (!url || !["http:", "https:"].includes(url.protocol) || !url.username || !url.password || url.hash)
    return undefined;
  const bucket = url.pathname.slice(1);
  const region = url.searchParams.get("region");
  if (!BUCKET.test(bucket) || [...url.searchParams.keys()].some((key) => key !== "region")) return undefined;
  try {
    return {
      endpoint: url.origin,
      bucket,
      accessKeyId: decodeURIComponent(url.username),
      secretAccessKey: decodeURIComponent(url.password),
      ...(region && { region }),
    };
  } catch {
    return undefined;
  }
}

/** Release an unused response even if its body has already failed. */
const discard = (response: Response | undefined) => response?.body?.cancel().catch(() => undefined);

/** Backpressure from the recipient does not count as waiting for the store. */
function downloadBody(body: ReadableStream<Uint8Array>, request: AbortController): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream(
    {
      async pull(stream) {
        const idle = setTimeout(() => request.abort(), ANSWER_MILLISECONDS);
        try {
          const { done, value } = await reader.read();
          if (done) stream.close();
          else stream.enqueue(value);
        } finally {
          clearTimeout(idle);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** S3 names what is missing in its error XML. Limit the body we read from the store. */
async function missingKey(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let xml = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done)
        return /^\s*(?:<\?xml[^?]*\?>\s*)?<Error(?:\s[^>]*)?>\s*<Code>\s*NoSuchKey\s*<\/Code>/.test(
          xml + decoder.decode(),
        );
      bytes += value.byteLength;
      if (bytes > 16 * 1024) return false;
      xml += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
    await discard(response);
  }
}

export function createS3Files(location: S3Location): SharedFiles {
  const { accessKeyId, secretAccessKey, region } = location;
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", ...(region && { region }) });

  /** A download's body, or `Busy` if the store fails to carry out the request. */
  async function request(name: string, init: RequestInit): Promise<ReadableStream<Uint8Array> | undefined> {
    const url = `${location.endpoint}/${location.bucket}/${name}`;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), ANSWER_MILLISECONDS);
    const signal =
      init.method === "GET"
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(DOWNLOAD_MILLISECONDS)])
        : controller.signal;
    try {
      // Sign with aws4fetch and own the retries so each rejected body is released before the next request.
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(await client.sign(url, { ...init, signal }));
        if (response.ok) {
          if (init.method === "GET" && response.body) return downloadBody(response.body, controller);
          await discard(response);
          return undefined;
        }
        if (response.status === 404 && init.method !== "PUT") {
          if (await missingKey(response)) return undefined;
          break;
        }
        await discard(response);
        if (attempt === RETRIES || (response.status < 500 && response.status !== 429)) break;
        await sleep(Math.random() * 50 * 2 ** attempt, undefined, { signal });
      }
    } catch {
      // Transport failures and deadlines are reported in the same way as other S3 failures.
    } finally {
      clearTimeout(deadline);
    }
    throw new Busy(`the list store failed on ${init.method} ${name}`);
  }

  return {
    async put(name, bytes) {
      await request(name, { method: "PUT", body: bytes });
    },
    async get(name) {
      return request(name, { method: "GET" });
    },
    async delete(name) {
      await request(name, { method: "DELETE" });
    },
  };
}
