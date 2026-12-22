// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  allowanceBatchHash,
  allowanceMessage,
  allowanceScope,
  ciphertextHash,
  fromBase64Url,
  generateTicketKeyPair,
  randomBytes,
  toBase64Url,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { createMembershipProof, DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import { currentEpoch, issueAllowance } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  artifacts,
  groupCommitments,
  publish,
  registerMember,
  submitBody,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildSigningProof } from "@petitions/test-helpers/proofs";
import { finalizeBlindedToken, prepareTicket } from "../src/protocol/ticket.ts";
import { sealSignerRecord } from "../src/protocol/record.ts";
import { submissionBody } from "../src/protocol/submission-body.ts";
import { fetchTransport, useTransport } from "../src/lib/site/api.ts";
import type { UnlockedAccount } from "../src/lib/account/index.ts";
import { collectAllowance } from "../src/lib/membership/allowance.ts";

// The device's side, for the last describe: its store is a map, the site's answer is set per test, and
// the worker finishes tickets only while `finishes` is true.
const client = vi.hoisted(() => ({
  device: new Map<string, unknown>(),
  epoch: undefined as unknown,
  finishes: true,
}));
vi.mock("../src/lib/site/device-store.ts", async () =>
  (await import("./device-memory.ts")).memoryDeviceStore(client.device),
);
vi.mock("../src/lib/membership/prover.ts", () => ({ commitmentFor: async () => "1" }));
vi.mock("../src/lib/membership/groups.ts", () => ({
  currentEpochKey: async () => client.epoch,
  proveMembership: async () => ({ merkleTreeRoot: "root" }),
}));
vi.mock("../src/lib/account/slots.ts", () => ({ deviceId: async () => "device", findDeviceSlot: () => 0 }));
vi.mock("../src/lib/site/signing-worker-client.ts", async () => {
  const ticket = await import("../src/protocol/ticket.ts");
  return {
    prepareTicketInWorker: ticket.prepareTicket,
    finalizeBlindedTokenInWorker: (...args: Parameters<typeof ticket.finalizeBlindedToken>) =>
      client.finishes ? ticket.finalizeBlindedToken(...args) : Promise.reject(new Error("worker stopped")),
  };
});

describe("the weekly allowance per device slot", () => {
  let harness: TestHarness;
  let member: Member;
  let other: Member;
  let petition: PublishedPetition;

  /** What a device sends: k fresh v2 tickets, blinded, and a proof binding them to the slot's week. */
  async function request(who: Member, slot: number, count = harness.context.settings().ticketsPerDevicePerWeek) {
    const epoch = (await currentEpoch(harness.context))!;
    const tickets = await Promise.all(
      Array.from({ length: count }, () =>
        prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: epoch.keys.ticket.publicKeySpki }),
      ),
    );
    const blinded = tickets.map((ticket) => ticket.blinded);
    const proof = await createMembershipProof({
      identitySecret: who.identitySecret,
      commitments: await groupCommitments(harness),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts,
      scope: await allowanceScope(epoch.epochId, slot),
      message: await allowanceMessage(epoch.epochId, slot, await allowanceBatchHash(blinded)),
    });
    return { epoch, tickets, body: { epochId: epoch.epochId, slot, proof, blinded } };
  }

  /** Counts uses of a ticket key from now until `stop()`. */
  function countSignings() {
    const box = harness.context.secretBox;
    const blindSign = box.blindSign.bind(box);
    let count = 0;
    box.blindSign = async (sealedKey, label, blinded) => {
      if (label.startsWith("ticket-key:") || label.startsWith("admission-key:")) count++;
      return blindSign(sealedKey, label, blinded);
    };
    return {
      stop: () => {
        box.blindSign = blindSign;
        return count;
      },
    };
  }

  beforeAll(async () => {
    harness = await createHarness();
    const author = await registerMember(harness);
    member = await registerMember(harness);
    other = await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author);
  });
  afterAll(() => harness.close());

  it("signs the slot's tickets once a week; an exact retry gets the same signatures; a ticket signs a petition", async () => {
    const { epoch, tickets, body } = await request(member, 0);
    const issued = await issueAllowance(harness.context, body);
    if (!issued.ok) throw new Error(issued.error);
    expect(issued.value.blindSignatures).toHaveLength(5);
    // A lost answer: the very same request is signed again, identically.
    const again = await issueAllowance(harness.context, body);
    expect(again.ok && again.value.blindSignatures.map(toBase64Url)).toEqual(
      issued.value.blindSignatures.map(toBase64Url),
    );
    // Another batch for the same slot this week is refused, before any signing.
    const other = (await request(member, 0)).body;
    const signings = countSignings();
    expect(await issueAllowance(harness.context, other)).toEqual({ ok: false, error: "allowance-spent" });
    // On the proof's own tag, before the proof is checked.
    const broken = { ...other, proof: { ...other.proof, points: [...other.proof.points].reverse() as never } };
    expect(await issueAllowance(harness.context, broken)).toEqual({ ok: false, error: "allowance-spent" });
    expect(signings.stop()).toBe(0);

    // One of the tickets signs a petition chosen afterwards.
    const ticket = tickets[2]!;
    const signature = await finalizeBlindedToken(
      ticket,
      epoch.keys.ticket.publicKeySpki,
      issued.value.blindSignatures[2]!,
    );
    const sealed = await sealSignerRecord(petition.keys.publicKey, petition.versionHash, { fullName: "Rita" });
    const proof = await buildSigningProof(
      {
        identitySecret: member.identitySecret,
        commitments: await groupCommitments(harness),
        treeDepth: DEFAULT_TREE_DEPTH,
        artifacts,
      },
      petition.petitionId,
      petition.versionHash,
      await ciphertextHash(sealed.ciphertext),
      ticket.token,
    );
    const submission = submissionBody({
      petitionId: petition.petitionId,
      versionHash: petition.versionHash,
      ciphertext: sealed.ciphertext,
      ticket,
      ticketSignature: signature,
      proof,
    });
    expect(await submitBody(harness, submission)).toEqual({ ok: true, value: undefined });
  });

  it("another slot is another weekly tag; slots, sizes, epochs and proofs are checked", async () => {
    expect((await issueAllowance(harness.context, (await request(member, 1)).body)).ok).toBe(true);
    const { slotsPerAccount, size } = {
      slotsPerAccount: harness.context.settings().ticketSlotsPerAccount,
      size: harness.context.settings().ticketsPerDevicePerWeek,
    };
    expect(await issueAllowance(harness.context, (await request(member, slotsPerAccount)).body)).toEqual({
      ok: false,
      error: "allowance-invalid",
    });
    expect(await issueAllowance(harness.context, (await request(member, 2, size - 1)).body)).toEqual({
      ok: false,
      error: "allowance-invalid",
    });
    const { body } = await request(member, 2);
    expect(await issueAllowance(harness.context, { ...body, epochId: "1999-01-01" })).toEqual({
      ok: false,
      error: "epoch-changed",
    });
    // The proof binds the batch: swapping a ticket breaks it.
    const swapped = [...body.blinded];
    swapped[0] = new Uint8Array(body.blinded[0]!.length).fill(1);
    expect(await issueAllowance(harness.context, { ...body, blinded: swapped })).toEqual({
      ok: false,
      error: "proof-invalid",
    });
    // A value not as long as the epoch key's modulus is refused before the proof is checked.
    swapped[0] = randomBytes(256);
    expect(await issueAllowance(harness.context, { ...body, blinded: swapped })).toEqual({
      ok: false,
      error: "allowance-invalid",
    });
    // A proof for another slot does not pass as this one.
    expect(await issueAllowance(harness.context, { ...body, slot: 1 })).toEqual({ ok: false, error: "proof-invalid" });
    expect((await issueAllowance(harness.context, body)).ok).toBe(true);
  });

  it("two different batches for one slot at the same moment: one is signed, the other refused (3.6)", async () => {
    const first = (await request(other, 0)).body;
    const second = (await request(other, 0)).body;
    const results = await Promise.all([
      issueAllowance(harness.context, first),
      issueAllowance(harness.context, second),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, error: "allowance-spent" }]);
  });
});

describe("collecting the allowance on the device", () => {
  afterEach(() => useTransport(fetchTransport));

  it("a batch that could not be finished here is not spent: the next try asks the site again", async () => {
    const pair = await generateTicketKeyPair();
    const privateKey = pair.privateKeyPkcs8;
    client.epoch = {
      epochId: "2026-11-16",
      keys: { ticket: pair.publicKeySpki },
      issueUntil: new Date(Date.now() + 86_400_000),
    };
    let requests = 0;
    useTransport({
      async request(path, init) {
        expect(path).toBe("/api/tickets/allowance");
        requests++;
        const { blinded } = init.body as { blinded: string[] };
        return {
          blindSignatures: await Promise.all(
            blinded.map(async (item) => toBase64Url(await blindSignTicket(privateKey, fromBase64Url(item)))),
          ),
        };
      },
    });
    const unlocked = {
      accountId: "account",
      amk: randomBytes(32),
      keyring: { identitySecret: toBase64Url(randomBytes(32)) },
    } as unknown as UnlockedAccount;
    const page = { ticketsPerDevice: 2, anonymityFloor: 1, treeDepth: 20, artifacts: { wasm: "w", zkey: "z" } };
    // Under a ticket key the log does not announce, nothing is prepared or asked.
    const announced = client.epoch as object;
    client.epoch = { ...announced, keys: {} };
    expect(await collectAllowance(unlocked, page)).toBe("unavailable");
    expect(requests).toBe(0);
    client.epoch = announced;
    client.finishes = false;
    expect(await collectAllowance(unlocked, page)).toBe("unavailable");
    client.finishes = true;
    expect(await collectAllowance(unlocked, page)).toBe("collected");
    expect(requests).toBe(2);
    expect(await collectAllowance(unlocked, page)).toBe("have");
  });
});
