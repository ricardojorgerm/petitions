// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The link between scratch nodes over HTTP: one POST per call, on a port of its own that only the other nodes
 * reach. Each call carries a MAC of its body under a key derived from `SERVER_SECRET`. Nothing here logs a call.
 */
import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { SCRATCH_SNAPSHOT_BUDGET_BYTES, unanswered, type LinkTransport } from "@petitions/adapter-postgres";
import type { SecretBox } from "@petitions/core";
import { fromBase64Url, toBase64Url } from "@petitions/crypto/primitives";
import { errorName } from "../error-text.ts";

/** The MAC of a call's body, under the link's own key from the server secret. */
const linkMac = (box: Pick<SecretBox, "mac">) => (body: Uint8Array) => box.mac("scratch-link", body);

/** A node that refuses the connection, the MAC or the call has not answered: its caller counts that as it counts a timeout. */
const notAnswered = (cause: unknown) => unanswered("the scratch node did not answer", cause);

export function linkOverHttp(box: Pick<SecretBox, "mac">): LinkTransport {
  const mac = linkMac(box);
  return (address) => async (call, signal) => {
    const body = new TextEncoder().encode(call);
    const headers = { authorization: toBase64Url(await mac(body)) };
    const response = await fetch(`http://${address}/`, { method: "POST", body, headers, signal }).catch(
      (cause: unknown) => {
        throw notAnswered(cause);
      },
    );
    if (!response.ok) throw notAnswered(response.status);
    return response.text();
  };
}

/** Answers the other nodes' calls on `port` with `answer`, once the call's MAC is the one this node computes. */
export function serveLink(options: {
  hostname: string;
  port: number;
  box: Pick<SecretBox, "mac">;
  answer: (call: string) => Promise<string>;
}): Server {
  const { hostname, port, answer } = options;
  const mac = linkMac(options.box);
  async function answerRequest(request: Request): Promise<Response> {
    // A call carries one shard's copy at most; a body without a stated length is not one of this program's.
    const length = Number(request.headers.get("content-length") ?? Infinity);
    if (!(length <= SCRATCH_SNAPSHOT_BUDGET_BYTES)) return new Response(null, { status: 413 });
    const body = new Uint8Array(await request.arrayBuffer());
    const given = fromBase64Url(request.headers.get("authorization") ?? "");
    const expected = await mac(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return new Response(null, { status: 401 });
    return new Response(await answer(new TextDecoder().decode(body)));
  }
  const fetch = (request: Request) =>
    answerRequest(request).catch((error: unknown) => {
      console.warn(`scratch link call failed (${errorName(error)})`);
      return new Response(null, { status: 500 });
    });
  return serve({ fetch, port, hostname }) as Server;
}
