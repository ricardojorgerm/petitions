// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalize, fromBase64Url } from "@petitions/crypto";
import {
  currentEpoch,
  ensureTicketEpochs,
  issueWithEmail,
  runGroupBatch,
  schedulerTick,
  sendDueEmails,
  type MailMessage,
} from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { finalizeBlindedToken, prepareTicket } from "../src/protocol/ticket.ts";
import {
  prepareSignature,
  publish,
  registerMember,
  retrieve,
  sign,
  submitBody,
  transition,
  type Member,
} from "@petitions/test-helpers/integration/actors";

describe("lifecycle transitions and the scheduler", () => {
  let harness: TestHarness;
  let author: Member;
  let member: Member;

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    member = await registerMember(harness);
    await registerMember(harness);
    await schedulerTick(harness.context);
  });
  afterAll(() => harness.close());

  it("extend once, close on schedule, refuse late signatures, adhesion, archive, purge", async () => {
    const petition = await publish(harness, author, {
      closesInDays: 3,
      adhesionDays: 30,
    });
    const closesOn = (await harness.context.storage.getPetition(petition.petitionId))!.closesOn;
    expect(
      (
        await transition(harness, author, petition, {
          kind: "extend",
          closesOn: "2026-11-05",
        })
      ).ok,
    ).toBe(true);
    expect(
      await transition(harness, author, petition, {
        kind: "extend",
        closesOn: "2026-11-10",
      }),
    ).toEqual({ ok: false, error: "already-extended" });
    expect(
      (
        await transition(harness, author, petition, {
          kind: "extend",
          closesOn: "2026-11-05",
        })
      ).ok,
    ).toBe(true); // idempotent
    expect(closesOn).toBe("2026-10-28");

    // A signature prepared before closing loses the race against closing.
    const prepared = await prepareSignature(harness, member, petition, {
      fullName: "Tarde",
    });
    harness.clock.current = new Date("2026-11-06T09:00:00Z");
    await schedulerTick(harness.context);
    expect((await harness.context.storage.getPetition(petition.petitionId))!.state).toBe("closed");
    expect(await submitBody(harness, prepared.body)).toEqual({
      ok: false,
      error: "petition-closed",
    });

    // Withdrawals and retrieval still work while closed.
    expect((await retrieve(harness, author, petition)).submissions).toHaveLength(1);

    // Delivery with admission opens adhesion for 30 days from admission.
    expect(
      (
        await transition(harness, author, petition, {
          kind: "recordDelivery",
          deliveredOn: "2026-11-06",
          admittedOn: "2026-11-06",
        })
      ).ok,
    ).toBe(true);
    const adhesion = (await harness.context.storage.getPetition(petition.petitionId))!;
    expect([adhesion.state, adhesion.adhesionEndsOn]).toEqual(["adhesion", "2026-12-06"]);
    await ensureTicketEpochs(harness.context);
    expect((await sign(harness, member, petition, { fullName: "Adesão" })).ok).toBe(true);

    // Adhesion ends on schedule, then the purge after retention.
    harness.clock.current = new Date("2026-12-07T09:00:00Z");
    await schedulerTick(harness.context);
    expect((await harness.context.storage.getPetition(petition.petitionId))!.state).toBe("archived");
    harness.clock.advanceDays(180);
    await schedulerTick(harness.context);
    const purged = (await harness.context.storage.getPetition(petition.petitionId))!;
    expect(purged.state).toBe("purged");
    expect(purged.privateKeyWraps).toEqual([]);
    // D, counts and logs remain; ciphertexts are gone.
    expect(await harness.context.storage.getPetitionVersion(petition.petitionId)).toBeDefined();
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(2);
    const [remaining] = await harness.database
      .sql`select count(*)::int as count from submissions where ciphertext is not null and petition_id = ${petition.petitionId}`;
    expect(remaining?.["count"]).toBe(0);
    const changes = await harness.context.storage.listPetitionChanges(petition.petitionId);
    expect(changes.map((change) => change.kind)).toEqual([
      "publish",
      "extend",
      "close",
      "recordDelivery",
      "close",
      "purge",
    ]);
  });

  it("closed petitions archive automatically after 90 days; delivery without adhesion archives", async () => {
    harness.clock.current = new Date("2027-07-01T09:00:00Z");
    await schedulerTick(harness.context);
    await runGroupBatch(harness.context);
    const a = await publish(harness, author, { closesInDays: 2 });
    const b = await publish(harness, author, {
      closesInDays: 2,
      adhesionDays: 0,
    });
    expect((await transition(harness, author, b, { kind: "close" })).ok).toBe(true);
    expect(
      await transition(harness, author, b, {
        kind: "recordDelivery",
        deliveredOn: "2027-07-01",
        admittedOn: "2027-07-01",
      }),
    ).toEqual({
      ok: false,
      error: "adhesion-not-configured",
    });
    expect(
      (
        await transition(harness, author, b, {
          kind: "recordDelivery",
          deliveredOn: "2027-07-01",
          admittedOn: null,
        })
      ).ok,
    ).toBe(true);
    expect((await harness.context.storage.getPetition(b.petitionId))!.state).toBe("archived");
    harness.clock.advanceDays(3);
    await schedulerTick(harness.context);
    expect((await harness.context.storage.getPetition(a.petitionId))!.state).toBe("closed");
    harness.clock.advanceDays(90);
    await schedulerTick(harness.context);
    expect((await harness.context.storage.getPetition(a.petitionId))!.state).toBe("archived");
    expect(await transition(harness, member, a, { kind: "close" })).toEqual({
      ok: false,
      error: "not-author",
    });
  });
});

describe("email route", () => {
  let harness: TestHarness;
  const sent: MailMessage[] = [];
  const mailer = {
    send: async (message: MailMessage) => void sent.push(message),
  };

  beforeAll(async () => {
    harness = await createHarness();
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());

  it("delays, batches and sends a generic email that never names the petition", async () => {
    const author = await registerMember(harness);
    await registerMember(harness);
    await registerMember(harness);
    await runGroupBatch(harness.context);
    const petition = await publish(harness, author, {
      slug: "habitacao-lisboa",
    });
    const epoch = (await currentEpoch(harness.context))!;
    const ticket = await prepareTicket({
      epochId: epoch.epochId,
      epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
    });
    const request = {
      epochId: epoch.epochId,
      blinded: ticket.blinded,
      email: " Eva@Example.org ",
      morePrivate: false,
      pendingId: "p".repeat(22),
    };
    harness.clock.advanceMinutes(1); // mid-slot: the next sending moment is a slot boundary away
    expect(await issueWithEmail(harness.context, request)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await issueWithEmail(harness.context, request)).toEqual({
      ok: true,
      value: undefined,
    }); // retry: no second email
    expect(
      await issueWithEmail(harness.context, {
        ...request,
        email: "not-an-email",
      }),
    ).toEqual({ ok: false, error: "email-invalid" });
    // The same ticket with the address corrected is a new request: its email is queued, not taken for a retry.
    const queued = async () => (await harness.database.sql`select count(*)::int as n from email_queue`)[0]!.n as number;
    const before = await queued();
    const corrected = { ...request, email: "eve@example.org" };
    expect(await issueWithEmail(harness.context, corrected)).toEqual({ ok: true, value: undefined });
    expect(await queued()).toBe(before + 1);
    // Only an address that normalizes to the same one is the same request.
    expect(await issueWithEmail(harness.context, { ...corrected, email: " EVE@example.org" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await queued()).toBe(before + 1);

    await schedulerTick(harness.context);
    await sendDueEmails(harness.context, mailer);
    expect(sent).toHaveLength(0); // it waits for the next sending moment (a slot boundary)
    harness.clock.advanceMinutes(15);
    await schedulerTick(harness.context);
    await sendDueEmails(harness.context, mailer);
    expect(sent.map((item) => item.to).sort()).toEqual(["eva@example.org", "eve@example.org"]);
    const message = sent.find((item) => item.to === "eva@example.org")!;
    const text = canonicalize(message);
    for (const forbidden of [petition.document.title, petition.slug, petition.petitionId, "habitacao"])
      expect(text).not.toContain(forbidden);
    const fragment = message.text.split("#")[1]!.trim();
    const [pendingId, epochId, signature] = fragment.split(".");
    expect([pendingId, epochId]).toEqual(["p".repeat(22), epoch.epochId]);
    const unblinded = await finalizeBlindedToken(ticket, epoch.keys.ticket.publicKeySpki, fromBase64Url(signature!));
    expect(unblinded.length).toBe(384);
    expect((await harness.database.sql`select count(*)::int as count from email_queue`)[0]?.["count"]).toBe(0);
  });

  it("rate-limits by keyed email HMAC", async () => {
    const limited = await createHarness({
      rateLimits: { emailsPerAddressPerWeek: 2 },
    });
    try {
      await ensureTicketEpochs(limited.context);
      const epoch = (await currentEpoch(limited.context))!;
      const results = [];
      for (let index = 0; index < 3; index++) {
        const { blinded } = await prepareTicket({
          epochId: epoch.epochId,
          epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
        });
        results.push(
          await issueWithEmail(limited.context, {
            epochId: epoch.epochId,
            blinded,
            email: "a@b.pt",
            morePrivate: true,
            pendingId: "q".repeat(22),
          }),
        );
      }
      expect(results.map((result) => result.ok)).toEqual([true, true, true]);
      expect((await limited.database.sql`select count(*)::int as n from email_queue`)[0]!.n).toBe(2);
      const malformed = new Uint8Array(256).fill(0xff);
      expect(
        await issueWithEmail(limited.context, {
          epochId: epoch.epochId,
          blinded: malformed,
          email: "c@d.pt",
          morePrivate: false,
          pendingId: "q".repeat(22),
        }),
      ).toEqual({
        ok: false,
        error: "blinded-invalid",
      });
      const rows = await limited.database.sql`select encode(key, 'hex') as key from budgets`;
      expect(JSON.stringify(rows)).not.toContain("a@b.pt");
    } finally {
      await limited.close();
    }
  });
});

describe("queued email expiry", () => {
  it("retries failed sends, does not block others, and deletes unsent emails once they are useless", async () => {
    const harness = await createHarness();
    try {
      await ensureTicketEpochs(harness.context);
      const epoch = (await currentEpoch(harness.context))!;
      const queue = async (email: string) => {
        const { blinded } = await prepareTicket({
          epochId: epoch.epochId,
          epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
        });
        expect(
          (
            await issueWithEmail(harness.context, {
              epochId: epoch.epochId,
              blinded,
              email,
              morePrivate: false,
              pendingId: "r".repeat(22),
            })
          ).ok,
        ).toBe(true);
      };
      await queue("down@example.org");
      await queue("up@example.org");
      const rows = await harness.database.sql<
        { expiresAt: Date; sendAfter: Date }[]
      >`select send_after, expires_at from email_queue`;
      for (const row of rows) {
        expect(row.expiresAt.getTime()).toBeLessThanOrEqual(harness.clock.now().getTime() + 72 * 3_600_000);
        expect(row.expiresAt.getTime()).toBeGreaterThan(row.sendAfter.getTime());
      }

      const sent: MailMessage[] = [];
      const flaky = {
        send: async (message: MailMessage) => {
          if (message.to === "down@example.org") throw new Error("smtp down");
          sent.push(message);
        },
      };
      harness.clock.advanceMinutes(5 * 60);
      await schedulerTick(harness.context);
      await sendDueEmails(harness.context, flaky);
      expect(sent.map((message) => message.to)).toEqual(["up@example.org"]);
      expect((await harness.database.sql`select count(*)::int as count from email_queue`)[0]?.["count"]).toBe(1);

      // Still failing a day later: kept for retry while it can be useful.
      harness.clock.advanceMinutes(24 * 60);
      await schedulerTick(harness.context);
      await sendDueEmails(harness.context, flaky);
      expect((await harness.database.sql`select count(*)::int as count from email_queue`)[0]?.["count"]).toBe(1);

      // Past the pending-signature lifetime it is deleted unsent, and never sent later.
      harness.clock.advanceMinutes(72 * 60);
      await schedulerTick(harness.context);
      await sendDueEmails(harness.context, flaky);
      expect((await harness.database.sql`select count(*)::int as count from email_queue`)[0]?.["count"]).toBe(0);
      const late: MailMessage[] = [];
      await schedulerTick(harness.context);
      await sendDueEmails(harness.context, { send: async (message) => void late.push(message) });
      expect(late).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
