// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  blindTicket,
  deriveAdmissionToken,
  finalizeTicket,
  fromBase64Url,
  importTicketPublicKey,
  randomBytes,
} from "@petitions/crypto";
import { identityCommitment } from "@petitions/crypto/semaphore-identity";
import {
  admit,
  currentEpoch,
  ensureTicketEpochs,
  issueWithEmail,
  MEMBERS_GROUP,
  sendDueEmails,
  today,
  type MailMessage,
  SITE_WIDE,
} from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { prepareTicket } from "../src/protocol/ticket.ts";

/** One email-route request with an admission, as the signing page sends it; and how to finish it. */
async function emailWithAdmission(harness: TestHarness, email: string, identity = randomBytes(32)) {
  const epoch = (await currentEpoch(harness.context))!;
  const commitment = identityCommitment(identity);
  const salt = randomBytes(32);
  const token = await deriveAdmissionToken({ epochId: epoch.epochId, commitment, salt });
  const admissionKey = await importTicketPublicKey(epoch.keys.admission.publicKeySpki);
  const admission = await blindTicket(admissionKey, token);
  const ticket = await prepareTicket({
    epochId: epoch.epochId,
    epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
  });
  const request = {
    epochId: epoch.epochId,
    blinded: ticket.blinded,
    email,
    morePrivate: false,
    pendingId: toPendingId(randomBytes(16)),
    admissionBlinded: admission.blinded,
  };
  /** The admission request the confirmation page sends, from the link's fourth part. */
  const finish = async (blindSignature: Uint8Array) => ({
    commitment,
    ticket: {
      epochId: epoch.epochId,
      salt,
      randomizer: admission.randomizer,
      signature: await finalizeTicket(admissionKey, token, admission, blindSignature),
    },
  });
  return { request, finish, commitment, epoch };
}
const toPendingId = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

// One retry: under a loaded full run, PostgreSQL has (rarely) reported "deadlock detected" between this
// suite's concurrent writes and another test database's setup; the assertions themselves are unchanged.
describe("admission at the email step", { retry: 1 }, () => {
  let harness: TestHarness;
  const sent: MailMessage[] = [];
  const mailer = { send: async (message: MailMessage) => void sent.push(message) };
  // Not schedulerTick: its advisory lock is database-wide, so another test file's tick would make it skip.
  const deliver = async () => {
    harness.clock.advanceMinutes(4 * 60 + 15);
    await sendDueEmails(harness.context, mailer);
  };
  const live = () => harness.context.storage.listGroupLeaves(MEMBERS_GROUP);

  beforeAll(async () => {
    harness = await createHarness({
      // One domain for every mailbox here, so its share is the whole cap; the share has its own tests.
      rateLimits: { admissionsPerDay: 6, admissionsPerDomainPerDay: 6, emailAdmissionsPerAddressPerWeek: 2 },
    });
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());

  it("one email carries both signatures; the click admits the identity at once, with no account", async () => {
    const { request, finish, commitment } = await emailWithAdmission(harness, "ana@example.org");
    expect(await issueWithEmail(harness.context, request)).toEqual({ ok: true, value: undefined });
    await deliver();
    expect(sent).toHaveLength(1);
    const parts = sent[0]!.text.split("#")[1]!.trim().split(".");
    expect(parts).toHaveLength(4);
    const admission = await finish(fromBase64Url(parts[3]!));
    const before = await harness.context.storage.latestGroupRoot(MEMBERS_GROUP);
    const answer = await admit(harness.context, admission);
    const after = await harness.context.storage.latestGroupRoot(MEMBERS_GROUP);
    expect(after!.batchNo).toBe((before?.batchNo ?? 0) + 1);
    // Its slot is open, so only this answer tells the newcomer what to prove against.
    expect(answer).toEqual({
      ok: true,
      value: { groupId: "members", from: 0, added: [commitment], batchNo: after!.batchNo, root: after!.root },
    });
    expect((await live()).map((leaf) => leaf.commitment)).toContain(commitment);
    // No account is linked to the new entry.
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(1);

    // The same admission again: the same answer, no new root.
    expect(await admit(harness.context, admission)).toEqual(answer);
    expect((await harness.context.storage.latestGroupRoot(MEMBERS_GROUP))!.batchNo).toBe(after!.batchNo);
    // A forged signature or another commitment is refused.
    expect(await admit(harness.context, { ...admission, commitment: "12345" })).toEqual({
      ok: false,
      error: "admission-invalid",
    });
    expect(
      await admit(harness.context, { ...admission, ticket: { ...admission.ticket, signature: randomBytes(256) } }),
    ).toEqual({
      ok: false,
      error: "admission-invalid",
    });
  });

  it("an identity already in the group answers the same and takes no second leaf", async () => {
    const identity = randomBytes(32);
    const first = await emailWithAdmission(harness, "bia@example.org", identity);
    const second = await emailWithAdmission(harness, "bia@example.org", identity);
    sent.length = 0;
    for (const attempt of [first, second])
      expect(await issueWithEmail(harness.context, attempt.request)).toEqual({ ok: true, value: undefined });
    await deliver();
    expect(sent).toHaveLength(2);
    for (const attempt of [first, second]) {
      const parts = sent
        .map((message) => message.text.split("#")[1]!.trim().split("."))
        .find((candidate) => candidate[0] === attempt.request.pendingId)!;
      expect(await admit(harness.context, await attempt.finish(fromBase64Url(parts[3]!)))).toMatchObject({
        ok: true,
        value: { added: expect.arrayContaining([first.commitment]) },
      });
    }
    expect((await live()).filter((leaf) => leaf.commitment === first.commitment)).toHaveLength(1);
  });

  it("a spent mailbox quota gives the same success and sends nothing; the site-wide cap answers busy", async () => {
    // bia@ used its two admissions this week: the third answers the same and queues no email.
    sent.length = 0;
    const third = await emailWithAdmission(harness, "bia@example.org");
    const places = await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context));
    expect(await issueWithEmail(harness.context, third.request)).toEqual({ ok: true, value: undefined });
    expect(await issueWithEmail(harness.context, third.request)).toEqual({ ok: true, value: undefined });
    await deliver();
    expect(sent).toHaveLength(0);
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(places);
    // An ordinary ticket email from the same mailbox still goes.
    const { admissionBlinded: _, ...ordinary } = (await emailWithAdmission(harness, "bia@example.org")).request;
    expect(await issueWithEmail(harness.context, ordinary)).toEqual({ ok: true, value: undefined });
    await deliver();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text.split("#")[1]!.trim().split(".")).toHaveLength(3);

    // Places are counted per day, before any email: once the day's are taken, every mailbox is told "busy".
    // The cap comes first, so even a mailbox whose own quota is spent hears "busy" then.
    let filled = 0;
    for (;;) {
      const result = await issueWithEmail(
        harness.context,
        (await emailWithAdmission(harness, `pessoa${filled}@example.org`)).request,
      );
      if (!result.ok) {
        expect(result).toEqual({ ok: false, error: "busy" });
        break;
      }
      expect(++filled).toBeLessThanOrEqual(6);
    }
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(6);
    expect(
      await issueWithEmail(harness.context, (await emailWithAdmission(harness, "bia@example.org")).request),
    ).toEqual({ ok: false, error: "busy" });
    // A full day costs no signing: neither key is opened before "busy" (review of step 7).
    const box = harness.context.secretBox;
    const blindSign = box.blindSign.bind(box);
    let signed = 0;
    box.blindSign = (async (...args: Parameters<typeof blindSign>) => (
      signed++,
      blindSign(...args)
    )) as typeof blindSign;
    try {
      expect(
        await issueWithEmail(harness.context, (await emailWithAdmission(harness, "rui@example.org")).request),
      ).toEqual({ ok: false, error: "busy" });
      expect(signed).toBe(0);
    } finally {
      box.blindSign = blindSign;
    }
    // The next day has places again.
    harness.clock.advanceMinutes(24 * 60);
    await ensureTicketEpochs(harness.context);
    expect(
      await issueWithEmail(harness.context, (await emailWithAdmission(harness, "cid@example.org")).request),
    ).toEqual({ ok: true, value: undefined });
  });
});

describe("each email domain's share of the day's admissions", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createHarness({
      rateLimits: { admissionsPerDay: 10, admissionsPerDomainPerDay: 2, emailAdmissionsPerAddressPerWeek: 1 },
    });
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());
  const ask = async (email: string) =>
    issueWithEmail(harness.context, (await emailWithAdmission(harness, email)).request);

  it("a catch-all domain reaches its share and hears busy; other domains and listed providers still pass", async () => {
    expect(await ask("a@catchall.example")).toEqual({ ok: true, value: undefined });
    expect(await ask("b@catchall.example")).toEqual({ ok: true, value: undefined });
    // The domain's two places are taken: busy, as the site-wide cap says it, naming no one.
    expect(await ask("c@catchall.example")).toEqual({ ok: false, error: "busy" });
    // Order: the domain share comes before the mailbox quota, so a spent mailbox there hears busy too.
    expect(await ask("a@catchall.example")).toEqual({ ok: false, error: "busy" });
    expect(await ask("ana@other.example")).toEqual({ ok: true, value: undefined });
    // A listed provider (the region's list; "webmail.test" in tests) is limited per mailbox only.
    for (const name of ["ana", "bia", "carla"])
      expect(await ask(`${name}@webmail.test`)).toEqual({ ok: true, value: undefined });
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(6);
    // The next day the domain has its share again.
    harness.clock.advanceMinutes(24 * 60);
    await ensureTicketEpochs(harness.context);
    expect(await ask("d@catchall.example")).toEqual({ ok: true, value: undefined });
  });

  it("caps concurrent plain ticket emails across aliases without spending admission places", async () => {
    const epoch = (await currentEpoch(harness.context))!;
    const prepare = async (email: string) => {
      const ticket = await prepareTicket({
        epochId: epoch.epochId,
        epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
      });
      return {
        epochId: epoch.epochId,
        blinded: ticket.blinded,
        email,
        morePrivate: false,
        pendingId: toPendingId(randomBytes(16)),
      };
    };
    const domain = "catchall-tickets.example";
    const requests = await Promise.all(["a", "b", "c"].map((alias) => prepare(`${alias}@${domain}`)));
    const day = today(harness.context);
    const before = await harness.context.storage.budgetSpent("admission", SITE_WIDE, day);
    const outcomes = await Promise.all(requests.map((request) => issueWithEmail(harness.context, request)));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(2);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([{ ok: false, error: "busy" }]);
    expect(await issueWithEmail(harness.context, requests[outcomes.findIndex((outcome) => outcome.ok)]!)).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await issueWithEmail(harness.context, await prepare("a@other-tickets.example"))).ok).toBe(true);
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(before);

    harness.clock.advanceMinutes(4 * 60 + 15);
    const sent: MailMessage[] = [];
    await sendDueEmails(harness.context, { send: async (message) => void sent.push(message) });
    expect(sent.filter((message) => message.to.endsWith(`@${domain}`))).toHaveLength(2);
    expect(await ask(`admission@${domain}`)).toEqual({ ok: false, error: "busy" });

    const mixed = "mixed-tickets.example";
    expect((await ask(`a@${mixed}`)).ok).toBe(true);
    expect((await issueWithEmail(harness.context, await prepare(`b@${mixed}`))).ok).toBe(true);
    expect(await issueWithEmail(harness.context, await prepare(`c@${mixed}`))).toEqual({ ok: false, error: "busy" });
  });
});

describe("admission signs only for a reserved place", () => {
  it.each([
    { admissions: 1, domain: 10, case: "last site-wide place" },
    { admissions: 10, domain: 1, case: "last domain place" },
  ])("racing for the $case: one email, one busy, and the admission key signs once", async ({ admissions, domain }) => {
    const harness = await createHarness({
      rateLimits: { admissionsPerDay: admissions, admissionsPerDomainPerDay: domain },
    });
    try {
      await ensureTicketEpochs(harness.context);
      const box = harness.context.secretBox;
      const blindSign = box.blindSign.bind(box);
      let admissionSignings = 0;
      box.blindSign = async (sealedKey, label, blinded) => {
        if (label.startsWith("admission-key:")) admissionSignings++;
        return blindSign(sealedKey, label, blinded);
      };
      const requests = await Promise.all(
        ["ana@race.example", "bia@race.example"].map(
          async (email) => (await emailWithAdmission(harness, email)).request,
        ),
      );
      const results = await Promise.all(requests.map((request) => issueWithEmail(harness.context, request)));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, error: "busy" }]);
      expect(admissionSignings).toBe(1);
      expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(1);
    } finally {
      await harness.close();
    }
  });
});

describe("a withdrawal confirmed by email", () => {
  it("queues one email whose link carries only the device's id, under the ordinary quota", async () => {
    const harness = await createHarness({ rateLimits: { emailsPerAddressPerWeek: 2 } });
    try {
      await ensureTicketEpochs(harness.context);
      const { issueWithdrawalEmail } = await import("@petitions/core");
      const messages: MailMessage[] = [];
      const request = { email: "Eva@Example.org", pendingId: "w".repeat(22), morePrivate: false };
      expect(await issueWithdrawalEmail(harness.context, request)).toEqual({ ok: true, value: undefined });
      expect(await issueWithdrawalEmail(harness.context, request)).toEqual({ ok: true, value: undefined });
      harness.clock.advanceMinutes(4 * 60 + 15);
      await sendDueEmails(harness.context, { send: async (message) => void messages.push(message) });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.to).toBe("eva@example.org");
      expect(messages[0]!.text).toContain(`/retirar#${"w".repeat(22)}`);
      expect(messages[0]!.subject).not.toBe("");
      // The ordinary per-mailbox quota counts it.
      expect((await issueWithdrawalEmail(harness.context, { ...request, pendingId: "x".repeat(22) })).ok).toBe(true);
      expect(await issueWithdrawalEmail(harness.context, { ...request, pendingId: "y".repeat(22) })).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await issueWithdrawalEmail(harness.context, { ...request, pendingId: "short" })).toEqual({
        ok: false,
        error: "blinded-invalid",
      });
    } finally {
      await harness.close();
    }
  });
});
