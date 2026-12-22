// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A TCP relay in front of one server (PostgreSQL or Valkey), which a test can break: refuse connections, go silent, or heal. */
import { createServer, connect as connectTcp, type Server, type Socket } from "node:net";

export interface Relay {
  /** The server's URL as its clients reach it through the relay. */
  readonly url: string;
  /** Open connections drop and new ones are refused, as when the machine is gone. */
  kill(): Promise<void>;
  /** Connections stay open and carry nothing, as when the process is stopped and its machine still answers. */
  silence(): void;
  /** Everything passes again, and what waited on a silent connection goes on. */
  heal(): Promise<void>;
  close(): Promise<void>;
}

export async function openRelay(target: string): Promise<Relay> {
  const upstream = new URL(target);
  const pairs = new Set<readonly [Socket, Socket]>();
  const joined = new Set<readonly [Socket, Socket]>();
  let silent = false;
  const join = (pair: readonly [Socket, Socket]) => {
    const [client, server] = pair;
    joined.add(pair);
    client.pipe(server).pipe(client);
  };
  const part = (pair: readonly [Socket, Socket]) => {
    const [client, server] = pair;
    joined.delete(pair);
    client.unpipe(server);
    server.unpipe(client);
    client.pause();
    server.pause();
  };

  const serve = (client: Socket) => {
    const server = connectTcp(Number(upstream.port), upstream.hostname);
    const pair = [client, server] as const;
    pairs.add(pair);
    if (silent) client.pause();
    else join(pair);
    client.on("close", () => {
      pairs.delete(pair);
      joined.delete(pair);
      server.destroy();
    });
    client.on("error", () => server.destroy());
    server.on("error", () => client.destroy());
  };
  const dropConnections = () => {
    for (const [client, server] of pairs) {
      client.destroy();
      server.destroy();
    }
    pairs.clear();
    joined.clear();
  };

  let listener: Server | undefined;
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const next = createServer(serve);
      next.once("error", reject);
      next.listen(port, "127.0.0.1", () => {
        listener = next;
        resolve((next.address() as { port: number }).port);
      });
    });
  const stopListening = async () => {
    const stopping = listener;
    listener = undefined;
    if (stopping) await new Promise<void>((resolve) => stopping.close(() => resolve()));
  };

  const port = await listen(0);
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  return {
    url: url.toString(),
    async kill() {
      dropConnections();
      await stopListening();
    },
    silence() {
      silent = true;
      for (const pair of [...joined]) part(pair);
    },
    async heal() {
      silent = false;
      for (const pair of pairs) if (!joined.has(pair)) join(pair);
      if (!listener) await listen(port);
    },
    async close() {
      dropConnections();
      await stopListening();
    },
  };
}
