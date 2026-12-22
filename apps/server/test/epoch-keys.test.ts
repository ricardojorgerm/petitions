// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureTicketEpochs,
  flushLogs,
  KEY_PURPOSES,
  minutesFrom,
  signBlinded,
  type KeyPurpose,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import {
  blindTicket,
  deriveTicketTokenV2,
  finalizeTicket,
  fromBase64Url,
  importTicketPublicKey,
  randomBytes,
  sha256,
  toHex,
} from "@petitions/crypto";
import { runChecks } from "@petitions/test-helpers/monitor";
import { waitForLockWaiter } from "@petitions/test-helpers/integration/actors";
import { createHarness, logged, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

interface ServedKey {
  epochId: string;
  keys: Record<KeyPurpose, string>;
}

describe("epoch keys: one per purpose for each ticket epoch, announced before use", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  const served = async () => ((await (await app.request("/api/tickets/keys")).json()) as { keys: ServedKey[] }).keys;
  /** The monitor's findings for `check` on the site as served, with the keys listing changed by `change`. */
  const monitored = async (
    check: string,
    change: (body: { keys: ServedKey[] }) => void,
    path = "/api/tickets/keys",
  ) => {
    const fetcher = (async (url: string) => {
      const response = await app.request(url);
      if (!url.includes(path)) return response;
      const body = (await response.json()) as { keys: ServedKey[] };
      change(body);
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const options = { site: "https://peticoes.test", rpId: "peticoes.test", fetcher, now: () => harness.clock.now() };
    const { findings } = await runChecks(options, { transparencyHead: null, submissionHeads: {} });
    return findings
      .filter((finding) => finding.check.startsWith(check))
      .map((finding) => finding.ok)
      .sort();
  };

  beforeAll(async () => {
    harness = await createHarness();
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp({ ...dependencies, context: harness.context });
    await ensureTicketEpochs(harness.context);
    await ensureTicketEpochs(harness.context);
    await harness.closeSlot();
  });
  afterAll(() => harness.close());

  it("the current and next epochs each get every purpose's key, logged once, all distinct", async () => {
    const keys = await served();
    expect(keys).toHaveLength(2);
    for (const purpose of KEY_PURPOSES) {
      const announced = await logged<{ epochId: string; publicKeyHash: string }>(harness, `${purpose}-key`);
      expect(announced).toHaveLength(2);
      for (const key of keys)
        expect(announced.find((entry) => entry.epochId === key.epochId)!.publicKeyHash).toBe(
          toHex(await sha256(fromBase64Url(key.keys[purpose]))),
        );
    }
    for (const key of keys) expect(new Set(Object.values(key.keys)).size).toBe(KEY_PURPOSES.length);
  });

  it("logs an epoch's keys with their slot, even when the slot closes while they are being stored", async () => {
    const h = await createHarness();
    try {
      let reach!: () => void, release!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      // The transaction that stores an epoch stays open once its entries are queued.
      const storage: typeof h.context.storage = {
        ...h.context.storage,
        transaction: (work) =>
          h.context.storage.transaction(async (transaction) => {
            const result = await work(transaction);
            reach();
            await held;
            return result;
          }),
      };
      const ensuring = ensureTicketEpochs({ ...h.context, storage });
      await reached;
      // The boundary passes meanwhile: appending the slot waits for the epoch, or its entries would come late.
      const later = minutesFrom(h.clock.now(), h.context.settings().slotMinutes);
      const flushing = flushLogs({ ...h.context, clock: { now: () => later } });
      await waitForLockWaiter(h, "anonymous-intake");
      release();
      await Promise.all([ensuring, flushing]);
      expect((await h.context.storage.listTransparency(0, 1000)).map((row) => row.kind).sort()).toEqual(
        KEY_PURPOSES.map((purpose) => `${purpose}-key`).sort(),
      );
    } finally {
      await h.close();
    }
  });

  it("a ticket signed for one purpose verifies under no other purpose's key", async () => {
    const [epoch] = await harness.context.storage.listTicketKeys();
    const token = await deriveTicketTokenV2({ epochId: epoch!.epochId, salt: randomBytes(32) });
    const guestKey = await importTicketPublicKey(epoch!.keys.guest.publicKeySpki);
    const ticket = await blindTicket(guestKey, token);
    const signature = await signBlinded(harness.context, epoch!, ticket.blinded, "guest");
    expect(await finalizeTicket(guestKey, token, ticket, signature!)).toBeInstanceOf(Uint8Array);
    const withdrawalSigned = await signBlinded(harness.context, epoch!, ticket.blinded, "guest-withdrawal");
    await expect(finalizeTicket(guestKey, token, ticket, withdrawalSigned!)).rejects.toThrow();
  });

  it("the monitor alarms on a key of any purpose the log does not announce, and on a key announced twice", async () => {
    for (const purpose of KEY_PURPOSES)
      expect(
        await monitored(`${purpose} key`, (body) => {
          body.keys[0]!.keys[purpose] = body.keys[1]!.keys[purpose];
        }),
      ).toEqual([false, true]);
    const twice = await monitored(
      "ticket key",
      (body) => {
        const { entries } = body as unknown as { entries: { kind: string }[] };
        entries.push(entries.find((entry) => entry.kind === "ticket-key")!);
      },
      "/api/transparency?page=0",
    );
    expect(twice).toEqual([false, true]);
  });

  it("the monitor passes the epochs as announced and served, and alarms when the epoch issuing now is not served", async () => {
    expect(await monitored("epoch", () => undefined)).toEqual([true, true, true]);
    expect(
      await monitored("epoch issuing now", (body) => {
        body.keys = [];
      }),
    ).toEqual([false]);
  });

  it("every purpose's key is destroyed with the ticket key", async () => {
    const [current] = await harness.context.storage.listTicketKeys();
    await harness.context.storage.destroyTicketKey(current!.epochId);
    const row = (await harness.context.storage.getTicketKey(current!.epochId))!;
    expect(row.destroyed).toBe(true);
    for (const purpose of KEY_PURPOSES) {
      expect(row.keys[purpose].privateKeySealed).toBeNull();
      expect(row.keys[purpose].publicKeySpki).not.toBeNull();
    }
  });

  it("the admission endpoint is wired, carries no session, and refuses an invalid admission", async () => {
    const response = await app.request("/api/admissions", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://peticoes.test" },
      body: JSON.stringify({ epochId: "x", commitment: "1", salt: "AA", randomizer: "AA", signature: "AA" }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("admission-invalid");
  });
});
