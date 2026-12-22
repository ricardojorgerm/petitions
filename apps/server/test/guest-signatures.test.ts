// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  currentEpoch,
  ensureTicketEpochs,
  issueGuestEmail,
  issueGuestWithdrawalEmail,
  issueWithdrawalEmail,
  issueWithEmail,
  minutesFrom,
  sendDueEmails,
  submitGuestWithdrawal,
  submitSignature,
  today,
  upgradeAdmission,
  windowIssues,
  type CoreContext,
  type MailMessage,
  type TicketKeyRow,
  SITE_WIDE,
} from "@petitions/core";
import {
  blindTicket,
  ciphertextHash,
  deriveAdmissionToken,
  deriveTicketTokenV2,
  finalizeTicket,
  fromBase64Url,
  guestWithdrawalTag,
  importTicketPublicKey,
  randomBytes,
  toBase64Url,
  toHex,
} from "@petitions/crypto";
import { identityCommitment } from "@petitions/crypto/semaphore-identity";
import { connect, createPostgresStorage } from "@petitions/adapter-postgres";
import { TEST_DATABASE_URL } from "@petitions/adapter-postgres/testing";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { semaphoreArtifactPaths } from "@petitions/crypto/artifacts";
import { DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import {
  artifacts,
  publish,
  registerMember,
  retrieve,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";
import { prepareTicket, type PreparedTicket } from "../../../apps/client/src/protocol/ticket.ts";
import { buildSigningProof } from "@petitions/test-helpers/proofs";
import { openStatement } from "../../../apps/client/src/protocol/statement.ts";
import { sealSignerRecord } from "../../../apps/client/src/protocol/record.ts";

/** A guest's proof: a fresh identity, alone in its group, for this record and ticket on this petition. */
async function throwawayProof(
  petition: PublishedPetition,
  ciphertextHash: Uint8Array,
  token: Uint8Array,
  depth = DEFAULT_TREE_DEPTH,
) {
  const identitySecret = randomBytes(32);
  const prover = {
    identitySecret,
    commitments: [identityCommitment(identitySecret)],
    treeDepth: depth,
    artifacts: depth === DEFAULT_TREE_DEPTH ? artifacts : semaphoreArtifactPaths(depth),
  };
  return buildSigningProof(prover, petition.petitionId, petition.versionHash, ciphertextHash, token);
}

/** The parts of a guest link: `g.<pendingId>.<epochId>.<signature>.<k_m>[.<capsule>]`. */
function guestLink(link: string) {
  const [marker, pendingId, epochId, signature, mailboxKey, capsule] = link.split("#")[1]!.split(".");
  expect(marker).toBe("g");
  return { pendingId: pendingId!, epochId: epochId!, signature: signature!, mailboxKey: mailboxKey!, capsule };
}

describe("guest signatures on the server: email, submission, withdrawal and joining after", () => {
  let harness: TestHarness;
  let author: Member;
  let guests: PublishedPetition;
  let membersOnly: PublishedPetition;
  let epoch: TicketKeyRow;
  const sent: MailMessage[] = [];
  const deliver = async () => {
    harness.clock.advanceMinutes(15);
    await sendDueEmails(harness.context, { send: async (message) => void sent.push(message) });
    return sent.splice(0).map((message) => message.text.slice(message.text.indexOf("https://")));
  };
  const blindFor = (key: Uint8Array | null | undefined) =>
    prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: key! });
  const request = (ticket: PreparedTicket, email: string) => ({
    epochId: epoch.epochId,
    blinded: ticket.blinded,
    email,
    morePrivate: false,
    pendingId: toBase64Url(randomBytes(16)),
  });
  /**
   * The context of a retry whose first look (at `lookup`) came before its accepted request committed: that
   * first call finds nothing, every later one reads storage as it is.
   */
  const racing = (
    lookup: "getCachedIssuance" | "getAdmissionUpgrade",
    { storage }: Pick<CoreContext, "storage"> = harness.context,
  ): CoreContext => {
    let looked = false;
    const hidden = new Proxy(storage, {
      get(target, key) {
        if (key === lookup && !looked) {
          looked = true;
          return async () => undefined;
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { ...harness.context, storage: hidden };
  };
  /** Holds the day's admission places at what is taken now, so the next new admission is "busy". */
  async function withAdmissionsFull(run: () => Promise<void>) {
    const { storage } = harness.context;
    const { revision } = await storage.getSiteLimits();
    const taken = await storage.budgetSpent("admission", SITE_WIDE, today(harness.context));
    await storage.setSiteLimits({ values: { admissionsPerDay: taken }, revision: revision + 1 });
    try {
      await run();
    } finally {
      await storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  }
  /** Asks for a guest signing email and returns the finished ticket and the link's parts. */
  async function guestTicket(email: string) {
    const ticket = await blindFor(epoch.keys.guest.publicKeySpki);
    expect(await issueGuestEmail(harness.context, request(ticket, email))).toEqual({ ok: true, value: undefined });
    const [link] = await deliver();
    const parts = guestLink(link!);
    const signature = await finalizeTicket(
      await importTicketPublicKey(epoch.keys.guest.publicKeySpki),
      ticket.token,
      ticket,
      fromBase64Url(parts.signature),
    );
    return { ticket, signature, parts };
  }
  async function guestBody(petition: PublishedPetition, secret: Uint8Array, email = "ana@example.org") {
    const record = await sealSignerRecord(
      petition.keys.publicKey,
      petition.versionHash,
      { fullName: "Ana Silva" },
      { guestTag: toHex(await guestWithdrawalTag(petition.petitionId, secret)) },
    );
    const { ticket, signature } = await guestTicket(email);
    return {
      petitionId: petition.petitionId,
      versionHash: petition.versionHash,
      ciphertext: record.ciphertext,
      ticket: { epochId: epoch.epochId, salt: ticket.salt, randomizer: ticket.randomizer, signature },
      proof: await throwawayProof(petition, record.ciphertextHash, ticket.token),
    };
  }

  beforeAll(async () => {
    harness = await createHarness({
      rateLimits: { guestTicketsPerAddressPerWeek: 4, emailsPerAddressPerWeek: 6, requestsPerIpPerMinute: 600 },
    });
    await ensureTicketEpochs(harness.context);
    epoch = (await currentEpoch(harness.context))!;
    author = await registerMember(harness);
    guests = await publish(harness, author, { slug: "convidados", guestSignatures: true });
    membersOnly = await publish(harness, author, { slug: "membros" });
    await harness.closeSlot();
  });
  afterAll(() => harness.close());

  it("a guest signing email carries the signature, k_m and a capsule; k_m follows the exact address", async () => {
    const first = (await guestTicket("ana+peticoes@example.org")).parts;
    const second = (await guestTicket("ana@example.org")).parts;
    expect(first.capsule).toBeDefined();
    // One quota bucket, two delivery addresses: two different mailbox keys.
    expect(first.mailboxKey).not.toBe(second.mailboxKey);
    expect((await guestTicket("ana+peticoes@example.org")).parts.mailboxKey).toBe(first.mailboxKey);
  });

  it("the guest quota answers like an accepted request and sends nothing", async () => {
    // Three of the bucket's four guest emails were used above.
    await guestTicket("ana@example.org");
    const over = await blindFor(epoch.keys.guest.publicKeySpki);
    expect(await issueGuestEmail(harness.context, request(over, "ana@example.org"))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await deliver()).toEqual([]);
  });

  it("the switch stops new guest signing emails only", async () => {
    const { revision } = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({ values: { guestSignatures: false }, revision: revision + 1 });
    try {
      const ticket = await blindFor(epoch.keys.guest.publicKeySpki);
      expect(await issueGuestEmail(harness.context, request(ticket, "bruno@example.org"))).toEqual({
        ok: false,
        error: "guest-disabled",
      });
      const withdrawal = await blindFor(epoch.keys["guest-withdrawal"].publicKeySpki);
      expect(await issueGuestWithdrawalEmail(harness.context, request(withdrawal, "bruno@example.org"))).toMatchObject({
        ok: true,
      });
      expect(await deliver()).toHaveLength(1);
    } finally {
      await harness.context.storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  });

  it("caps each kind of email site-wide, and signing never spends what withdrawals need", async () => {
    const { storage, config } = harness.context;
    const day = today(harness.context);
    /** The context with a site-wide budget held at what is spent now, so its next email is "busy". */
    const full = async (budget: "signing-email" | "withdrawal-email", cap: keyof typeof config.rateLimits) => ({
      ...harness.context,
      config: {
        ...config,
        rateLimits: { ...config.rateLimits, [cap]: await storage.budgetSpent(budget, SITE_WIDE, day) },
      },
    });
    const busy = { ok: false, error: "busy" };
    const accepted = { ok: true, value: undefined };
    const guest = async () => request(await blindFor(epoch.keys.guest.publicKeySpki), "carla@example.org");
    const withdrawal = async () =>
      request(await blindFor(epoch.keys["guest-withdrawal"].publicKeySpki), "carla@example.org");
    const member = async () => request(await blindFor(epoch.keys.ticket.publicKeySpki), "carla@example.org");

    const signingFull = await full("signing-email", "signingEmailsPerDay");
    expect(await issueGuestEmail(signingFull, await guest())).toEqual(busy);
    expect(await issueWithEmail(signingFull, await member())).toEqual(busy);
    expect(await issueGuestWithdrawalEmail(signingFull, await withdrawal())).toEqual(accepted);
    expect(await issueWithdrawalEmail(signingFull, await withdrawal())).toEqual(accepted);
    expect(await deliver()).toHaveLength(2);

    const withdrawalsFull = await full("withdrawal-email", "withdrawalEmailsPerDay");
    expect(await issueGuestWithdrawalEmail(withdrawalsFull, await withdrawal())).toEqual(busy);
    expect(await issueWithdrawalEmail(withdrawalsFull, await withdrawal())).toEqual(busy);
    expect(await issueWithEmail(withdrawalsFull, await member())).toEqual(accepted);
    expect(await deliver()).toHaveLength(1);

    // A request that passed the early look before the last email took the budget: refused inside its
    // transaction, which leaves nothing behind, so the same request is accepted once there is room.
    const asked = await guest();
    const unseen = new Proxy(storage, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        return key === "budgetSpent" ? async () => 0 : typeof value === "function" ? value.bind(target) : value;
      },
    });
    const spent = await storage.budgetSpent("guest-email", SITE_WIDE, day);
    expect(
      await issueGuestEmail({ ...(await full("signing-email", "signingEmailsPerDay")), storage: unseen }, asked),
    ).toEqual(busy);
    expect(await storage.budgetSpent("guest-email", SITE_WIDE, day)).toBe(spent);
    expect(await issueGuestEmail(harness.context, asked)).toEqual(accepted);
    expect(await deliver()).toHaveLength(1);
  });

  it("answers a retry that raced its accepted request as accepted, not refused for the last place", async () => {
    const asked = request(await blindFor(epoch.keys.guest.publicKeySpki), "ines@example.org");
    expect(await issueGuestEmail(harness.context, asked)).toEqual({ ok: true, value: undefined });
    await deliver();
    const { storage } = harness.context;
    const { revision } = await storage.getSiteLimits();
    const placesTaken = await storage.budgetSpent("guest-email", SITE_WIDE, today(harness.context));
    await storage.setSiteLimits({ values: { guestTicketsPerDay: placesTaken }, revision: revision + 1 });
    try {
      expect(await issueGuestEmail(racing("getCachedIssuance"), asked)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await deliver()).toEqual([]);
    } finally {
      await storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  });

  it("answers an accepted retry from main while scratch cannot be read, and fails a new body", async () => {
    const body = await guestBody(guests, randomBytes(16), "joana@example.org");
    expect(await submitSignature(harness.context, "guest", body)).toEqual({ ok: true, value: undefined });
    const scratchDown = {
      ...harness.context,
      intake: {
        find: async () => {
          throw new Error("scratch unavailable");
        },
      } as unknown as NonNullable<CoreContext["intake"]>,
    };
    expect(await submitSignature(scratchDown, "guest", body)).toEqual({ ok: true, value: undefined });
    const fresh = await guestBody(guests, randomBytes(16), "joana@example.org");
    await expect(submitSignature(scratchDown, "guest", fresh)).rejects.toThrow("scratch unavailable");
  });

  it("accepts a guest submission, answers its exact retry the same, and refuses a second use of the ticket", async () => {
    const body = await guestBody(guests, randomBytes(16), "carla@example.org");
    expect(await submitSignature(harness.context, "guest", body)).toEqual({ ok: true, value: undefined });
    expect(await submitSignature(harness.context, "guest", body)).toEqual({ ok: true, value: undefined });
    const other = await sealSignerRecord(guests.keys.publicKey, guests.versionHash, { fullName: "X" });
    const token = await deriveTicketTokenV2(body.ticket);
    const proof = await throwawayProof(guests, other.ciphertextHash, token);
    expect(await submitSignature(harness.context, "guest", { ...body, ciphertext: other.ciphertext, proof })).toEqual({
      ok: false,
      error: "ticket-spent",
    });
    // A spent ticket is refused before its proof costs a check: this proof is for another record.
    expect(await submitSignature(harness.context, "guest", { ...body, ciphertext: other.ciphertext })).toEqual({
      ok: false,
      error: "ticket-spent",
    });
  });

  it("checks the guest's proof like a member's, over any root, and keeps no nullifier", async () => {
    const body = await guestBody(guests, randomBytes(16), "filipa@example.org");
    const token = await deriveTicketTokenV2(body.ticket);
    const other = await sealSignerRecord(guests.keys.publicKey, guests.versionHash, { fullName: "Y" });
    const refused = { ok: false, error: "proof-invalid" };
    // Bound to another record, another petition, or made at another depth: refused, and the ticket is not spent.
    expect(await submitSignature(harness.context, "guest", { ...body, ciphertext: other.ciphertext })).toEqual(refused);
    const elsewhere = await throwawayProof(membersOnly, await ciphertextHash(body.ciphertext), token);
    expect(await submitSignature(harness.context, "guest", { ...body, proof: elsewhere })).toEqual(refused);
    const shallow = await throwawayProof(guests, await ciphertextHash(body.ciphertext), token, 16);
    expect(await submitSignature(harness.context, "guest", { ...body, proof: shallow })).toEqual(refused);
    expect(await submitSignature(harness.context, "guest", { ...body, proof: { points: [] } as never })).toEqual(
      refused,
    );
    expect(await submitSignature(harness.context, "guest", body)).toEqual({ ok: true, value: undefined });

    const { submissions } = await retrieve(harness, author, guests);
    const statements = await Promise.all(
      submissions.map((row) =>
        openStatement(guests.keys.privateKey, guests.versionHash, row.sealedStatement, "signature"),
      ),
    );
    // Exactly the guest's statement: no nullifier, no root.
    expect(statements).toContainEqual({
      kind: "signature",
      signer: "guest",
      data: { ciphertextHash: toHex(await ciphertextHash(body.ciphertext)), proof: { kind: "none" } },
    });
  });

  it("caps a domain's withdrawal emails for the day, apart from its signing emails and from exempt domains", async () => {
    const { revision } = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({
      values: { admissionsPerDomainPerDay: 2, exemptDomains: ["grande.example"] },
      revision: revision + 1,
    });
    try {
      const guestWithdrawal = async (email: string) =>
        issueGuestWithdrawalEmail(
          harness.context,
          request(await blindFor(epoch.keys["guest-withdrawal"].publicKeySpki), email),
        );
      const memberWithdrawal = (email: string) =>
        issueWithdrawalEmail(harness.context, {
          email,
          pendingId: toBase64Url(randomBytes(16)),
          morePrivate: false,
        });
      // A domain that takes mail for any name: each address is under its own limit, the domain is not.
      // Both withdrawal routes spend the one budget.
      expect(await guestWithdrawal("a1@qualquer.example")).toEqual({ ok: true, value: undefined });
      expect(await memberWithdrawal("a2@qualquer.example")).toEqual({ ok: true, value: undefined });
      expect(await guestWithdrawal("a3@qualquer.example")).toEqual({ ok: false, error: "busy" });
      expect(await memberWithdrawal("a4@qualquer.example")).toEqual({ ok: false, error: "busy" });
      // Signing from that domain spends another budget, in both directions.
      expect(
        await issueGuestEmail(
          harness.context,
          request(await blindFor(epoch.keys.guest.publicKeySpki), "a5@qualquer.example"),
        ),
      ).toEqual({ ok: true, value: undefined });
      for (const name of ["b1", "b2", "b3"])
        await issueGuestEmail(
          harness.context,
          request(await blindFor(epoch.keys.guest.publicKeySpki), `${name}@outro.example`),
        );
      expect(await guestWithdrawal("b4@outro.example")).toEqual({ ok: true, value: undefined });
      // Another domain has its own budget, and an exempt one has none.
      for (const name of ["c1", "c2", "c3"])
        expect(await guestWithdrawal(`${name}@grande.example`)).toEqual({ ok: true, value: undefined });
      expect(await deliver()).toHaveLength(2 + 1 + 2 + 1 + 3);
    } finally {
      await harness.context.storage.setSiteLimits({ values: {}, revision: revision + 2 });
    }
  });

  it("refuses guests on a members-only petition, and a ticket signed with any other key", async () => {
    const body = await guestBody(membersOnly, randomBytes(16), "duarte@example.org");
    expect(await submitSignature(harness.context, "guest", body)).toEqual({ ok: false, error: "guest-not-allowed" });
    // A withdrawal ticket, blind-signed through the withdrawal route, is no signing ticket.
    const withdrawal = await blindFor(epoch.keys["guest-withdrawal"].publicKeySpki);
    await issueGuestWithdrawalEmail(harness.context, request(withdrawal, "duarte@example.org"));
    const [link] = await deliver();
    const forged = await guestBody(guests, randomBytes(16), "duarte@example.org");
    expect(
      await submitSignature(harness.context, "guest", {
        ...forged,
        ticket: {
          epochId: epoch.epochId,
          salt: withdrawal.salt,
          randomizer: withdrawal.randomizer,
          signature: fromBase64Url(guestLink(link!).signature),
        },
      }),
    ).toEqual({ ok: false, error: "ticket-invalid" });
  });

  it("files one guest notice per withdrawal ticket a day, sealed with the secret, and none on forgery", async () => {
    const secret = randomBytes(16);
    await submitSignature(harness.context, "guest", await guestBody(guests, secret, "eva@example.org"));
    const ticket = await blindFor(epoch.keys["guest-withdrawal"].publicKeySpki);
    await issueGuestWithdrawalEmail(harness.context, request(ticket, "eva@example.org"));
    const [link] = await deliver();
    const signature = await finalizeTicket(
      await importTicketPublicKey(epoch.keys["guest-withdrawal"].publicKeySpki),
      ticket.token,
      ticket,
      fromBase64Url(guestLink(link!).signature),
    );
    const notice = {
      petitionId: guests.petitionId,
      ticket: { epochId: epoch.epochId, salt: ticket.salt, randomizer: ticket.randomizer, signature },
      secret,
    };
    expect(await submitGuestWithdrawal(harness.context, notice)).toEqual({ ok: true, value: undefined });
    // Another notice with the same ticket the same day: the ordinary answer, nothing filed.
    expect(await submitGuestWithdrawal(harness.context, { ...notice, secret: randomBytes(16) })).toEqual({
      ok: true,
      value: undefined,
    });
    // The notice again is its exact retry (the operation names the ticket and secret, not the signature over it);
    // a new notice on a forged signature is refused.
    expect(await submitGuestWithdrawal(harness.context, notice)).toEqual({ ok: true, value: undefined });
    expect(
      await submitGuestWithdrawal(harness.context, {
        ...notice,
        secret: randomBytes(16),
        ticket: { ...notice.ticket, signature: randomBytes(256) },
      }),
    ).toEqual({ ok: false, error: "ticket-invalid" });
    expect(await submitGuestWithdrawal(harness.context, { ...notice, secret: randomBytes(15) })).toEqual({
      ok: false,
      error: "secret-invalid",
    });
    await harness.closeSlot();
    const contents = await retrieve(harness, author, guests, "full");
    const opened = await Promise.all(
      contents.notices.map((row) =>
        openStatement(guests.keys.privateKey, guests.versionHash, row.sealedStatement, "withdrawal"),
      ),
    );
    expect(opened).toEqual([
      { kind: "withdrawal", signer: "guest", data: { proof: { kind: "secret", secret: toBase64Url(secret) } } },
    ]);
  });

  describe("joining the group with the link's capsule", () => {
    const admission = async () => {
      const token = await deriveAdmissionToken({
        epochId: epoch.epochId,
        commitment: identityCommitment(randomBytes(32)),
        salt: randomBytes(32),
      });
      return (await blindTicket(await importTicketPublicKey(epoch.keys.admission.publicKeySpki), token)).blinded;
    };

    it("admits once per capsule; the exact retry gets the same signature and spends nothing more", async () => {
      const { parts } = await guestTicket("filipa@example.org");
      const upgrade = {
        capsule: fromBase64Url(parts.capsule!),
        epochId: epoch.epochId,
        admissionBlinded: await admission(),
      };
      const first = await upgradeAdmission(harness.context, upgrade);
      expect(first.ok).toBe(true);
      const places = await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context));
      expect(await upgradeAdmission(harness.context, upgrade)).toEqual(first);
      expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(places);
      expect(await upgradeAdmission(harness.context, { ...upgrade, admissionBlinded: await admission() })).toEqual({
        ok: false,
        error: "capsule-used",
      });
    });

    it("answers that racing twin on a pool of one connection: the transaction reads through itself", async () => {
      const { parts } = await guestTicket("judite@example.org");
      const upgrade = {
        capsule: fromBase64Url(parts.capsule!),
        epochId: epoch.epochId,
        admissionBlinded: await admission(),
      };
      const first = await upgradeAdmission(harness.context, upgrade);
      const single = connect(TEST_DATABASE_URL, { max: 1, schema: harness.database.schema });
      try {
        // A read through the pool inside the transaction would wait for the one connection the transaction holds.
        const twin = upgradeAdmission(
          racing("getAdmissionUpgrade", { storage: createPostgresStorage(single) }),
          upgrade,
        );
        const stuck = new Promise((resolve) => setTimeout(resolve, 3000, "stuck"));
        expect(await Promise.race([twin, stuck])).toEqual(first);
      } finally {
        await single.end({ timeout: 0 });
      }
    });

    it("answers a member email that raced its accepted twin as accepted, not busy, and sends nothing", async () => {
      const asked = {
        ...request(await blindFor(epoch.keys.ticket.publicKeySpki), "jorge@example.org"),
        admissionBlinded: await admission(),
      };
      expect(await issueWithEmail(harness.context, asked)).toEqual({ ok: true, value: undefined });
      expect(await deliver()).toHaveLength(1);
      await withAdmissionsFull(async () => {
        expect(
          await issueWithEmail(harness.context, {
            ...asked,
            pendingId: toBase64Url(randomBytes(16)),
            admissionBlinded: await admission(),
            blinded: (await blindFor(epoch.keys.ticket.publicKeySpki)).blinded,
          }),
        ).toEqual({
          ok: false,
          error: "busy",
        });
        expect(await issueWithEmail(racing("getCachedIssuance"), asked)).toEqual({ ok: true, value: undefined });
      });
      expect(await deliver()).toEqual([]);
    });

    it("refuses a capsule that does not open under the server secret", async () => {
      expect(
        await upgradeAdmission(harness.context, {
          capsule: randomBytes(80),
          epochId: epoch.epochId,
          admissionBlinded: await admission(),
        }),
      ).toEqual({ ok: false, error: "capsule-invalid" });
    });

    it("charges the capsule's quota bucket as it is, even one that is no address on its own", async () => {
      // Delivered to "+peticoes@example.org"; without its tag, the bucket is "@example.org".
      const { parts } = await guestTicket("+peticoes@example.org");
      const upgrade = {
        capsule: fromBase64Url(parts.capsule!),
        epochId: epoch.epochId,
        admissionBlinded: await admission(),
      };
      expect((await upgradeAdmission(harness.context, upgrade)).ok).toBe(true);
    });

    it("ends every capsule asked for in one slot at the same tick, a lifetime after the slot", async () => {
      const { slotMinutes } = harness.context.settings();
      await harness.closeSlot();
      const end = minutesFrom(
        harness.clock.now(),
        slotMinutes + harness.context.config.windows.pendingSignatureHours * 60,
      ).getTime();
      // Three moments of one slot, then the start of the next.
      for (const [index, minutes] of [0, 7, slotMinutes - 8, 1].entries()) {
        harness.clock.advanceMinutes(minutes);
        const asked = request(await blindFor(epoch.keys.guest.publicKeySpki), `slot${index}@example.org`);
        expect(await issueGuestEmail(harness.context, asked)).toEqual({ ok: true, value: undefined });
      }
      // What the server secret opens in each queued link.
      const capsules = await Promise.all(
        (await deliver()).map(async (link) => {
          const sealed = fromBase64Url(guestLink(link).capsule!);
          const opened = await harness.context.secretBox.open(sealed, "mailbox-capsule");
          return { sealed, until: (JSON.parse(new TextDecoder().decode(opened)) as { until: number }).until };
        }),
      );
      capsules.sort((left, right) => left.until - right.until);
      expect(capsules.map((capsule) => capsule.until)).toEqual([end, end, end, end + slotMinutes * 60_000]);

      const upgrade = async (capsule: Uint8Array) =>
        upgradeAdmission(harness.context, { capsule, epochId: epoch.epochId, admissionBlinded: await admission() });
      harness.clock.advanceMinutes((end - harness.clock.now().getTime()) / 60_000 - 1);
      expect((await upgrade(capsules[0]!.sealed)).ok).toBe(true);
      harness.clock.advanceMinutes(1);
      expect(await upgrade(capsules[1]!.sealed)).toEqual({ ok: false, error: "capsule-invalid" });
    });

    // Last: it moves the clock past the capsules' lifetime, then past the epoch's redemption.
    it("after the capsule ends, its exact retry still succeeds and an unused one is refused", async () => {
      const used = (await guestTicket("gil@example.org")).parts;
      const unused = (await guestTicket("helena@example.org")).parts;
      const upgrade = {
        capsule: fromBase64Url(used.capsule!),
        epochId: epoch.epochId,
        admissionBlinded: await admission(),
      };
      const first = await upgradeAdmission(harness.context, upgrade);
      expect(first.ok).toBe(true);
      harness.clock.advanceMinutes(harness.context.config.windows.pendingSignatureHours * 60 + 1);
      expect(await upgradeAdmission(harness.context, upgrade)).toEqual(first);
      expect(
        await upgradeAdmission(harness.context, {
          capsule: fromBase64Url(unused.capsule!),
          epochId: epoch.epochId,
          admissionBlinded: await admission(),
        }),
      ).toEqual({ ok: false, error: "capsule-invalid" });
      // Past redemption, with the key not yet destroyed: refused, not signed with the key still kept.
      harness.clock.advanceMinutes((epoch.redeemUntil.getTime() - harness.clock.now().getTime()) / 60_000 + 1);
      expect((await harness.context.storage.getTicketKey(epoch.epochId))?.keys.admission.privateKeySealed).toBeTruthy();
      expect(await upgradeAdmission(harness.context, upgrade)).toEqual({ ok: false, error: "epoch-not-redeemable" });
    });
  });

  // After the last one above: a new epoch, and a relay that is down for as long as a device waits.
  it("sends no email once the device has stopped waiting for it", async () => {
    await ensureTicketEpochs(harness.context);
    epoch = (await currentEpoch(harness.context))!;
    const lifetime = harness.context.config.windows.pendingSignatureHours * 60;
    const ask = async (name: string) => {
      const guest = request(await blindFor(epoch.keys.guest.publicKeySpki), `${name}@example.org`);
      expect(await issueGuestEmail(harness.context, guest)).toEqual({ ok: true, value: undefined });
      const withdrawal = { email: `${name}@example.net`, pendingId: guest.pendingId, morePrivate: false };
      expect(await issueWithdrawalEmail(harness.context, withdrawal)).toEqual({ ok: true, value: undefined });
    };
    const sentAfter = async (minutes: number) => {
      harness.clock.advanceMinutes(minutes);
      return sendDueEmails(harness.context, { send: async () => {} });
    };
    // Asked for seven minutes into a slot; in the slot before the one the wait ends in, both still go.
    await harness.closeSlot();
    harness.clock.advanceMinutes(7);
    await ask("early");
    expect(await sentAfter(lifetime - 8)).toBe(2);
    // A minute after, still in the slot the wait ended in, neither does.
    await harness.closeSlot();
    harness.clock.advanceMinutes(7);
    await ask("late");
    expect(await sentAfter(lifetime + 1)).toBe(0);
  });

  it("sends the slowest email before its link ends, with the shortest wait the settings check accepts", async () => {
    // A delay of 30 minutes, slots of 15 and a device that waits an hour: the delay and two slots.
    const wait = { min: 30, max: 30 };
    const windows = { ...harness.context.config.windows, emailDelayMinutes: wait, emailPrivateDelayMinutes: wait };
    const config = { ...harness.context.config, windows: { ...windows, pendingSignatureHours: 1 } };
    expect(windowIssues(config)).toEqual([]);
    // With slots of 30 minutes, an email asked for mid-slot would be due only at the boundary its link ends on.
    expect(windowIssues({ windows: { ...config.windows, slotMinutes: 30 } })).toHaveLength(1);
    const context = { ...harness.context, config };
    await ensureTicketEpochs(context);
    epoch = (await currentEpoch(context))!;
    // Asked for at each minute of a slot: the email is due at a sending moment, and goes out at it.
    for (let minute = 0; minute < 15; minute++) {
      await harness.closeSlot();
      harness.clock.advanceMinutes(minute);
      const guest = request(await blindFor(epoch.keys.guest.publicKeySpki), `slow${minute}@example.org`);
      expect(await issueGuestEmail(context, guest)).toEqual({ ok: true, value: undefined });
      harness.clock.advanceMinutes(30);
      if (minute > 0) await harness.closeSlot();
      expect(await sendDueEmails(context, { send: async () => {} })).toBe(1);
    }
  });
});
