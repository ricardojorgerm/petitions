// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One-shot generator for a fresh frozen sample archive (never overwrite a committed fixture):
 *   node apps/server/test/fixtures/generate-archive-v4.ts /tmp/sample
 */
import assert from "node:assert/strict";
import {
  changeLimits,
  currentEpoch,
  currentLimits,
  ensureTicketEpochs,
  err,
  fileReport,
  installAdministratorRecovery,
  moderatePetition,
  ok,
  runLifecycleSchedule,
  today,
  type ModerationRequest,
} from "@petitions/core";
import {
  concatBytes,
  copyIntoFreshBuffer,
  fromBase64Url,
  randomBytes,
  sha256,
  toBase64Url,
  utf8,
  type CborValue,
} from "@petitions/crypto";
import { encodeCbor } from "@petitions/test-helpers/cbor";
import {
  nextBatch,
  publish,
  registerMember,
  reportBody,
  retrieve,
  sign,
  transition,
  withdraw,
  type Member,
} from "@petitions/test-helpers/integration/actors";
import { createHarness, noChallenge, testConfig, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { createAdministratorMaterial } from "../../src/admin-material.ts";
import { exportInstance } from "../../src/archive/instance-archive.ts";
import { createSecretBox } from "../../src/security/secret-box.ts";

const SECRET = new Uint8Array(32).fill(42);
const SLUG = "mais-arvores";
const TITLE = "Mais árvores no bairro";
const SUMMARY = "Pedimos à junta que plante árvores nas ruas do bairro.";
const ORIGIN = testConfig().site.origin;
const COSE_ED25519 = (raw: Uint8Array) =>
  encodeCbor(
    new Map<number, CborValue>([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, raw],
    ]),
  );

async function sampleHarness(): Promise<{ harness: TestHarness; member: () => Promise<Member> }> {
  const harness = await createHarness({ retention: { autoArchiveAfterCloseDays: 1, purgeAfterArchiveDays: 1 } });
  const keys = new Map<string, { privateKey: CryptoKey; counter: number }>();
  Object.assign(harness.context, {
    secretBox: await createSecretBox(SECRET),
    assertions: {
      async verifyAssertion(response: unknown, challenge: Uint8Array) {
        const { credentialId, challenge: asked } = response as { credentialId: string; challenge: string };
        const credential = harness.credentials.get(credentialId);
        const key = keys.get(credentialId);
        if (!credential || !key || asked !== toBase64Url(challenge)) return err("assertion-invalid");
        const counter = new Uint8Array(4);
        new DataView(counter.buffer).setUint32(0, ++key.counter);
        const authenticatorData = concatBytes(
          await sha256(utf8(new URL(ORIGIN).hostname)),
          Uint8Array.of(0x05),
          counter,
        );
        const clientDataJSON = utf8(JSON.stringify({ type: "webauthn.get", challenge: asked, origin: ORIGIN }));
        const signed = concatBytes(authenticatorData, await sha256(clientDataJSON));
        const signature = new Uint8Array(
          await crypto.subtle.sign("Ed25519", key.privateKey, copyIntoFreshBuffer(signed)),
        );
        await harness.context.storage.acceptCredentialCounter(credentialId, key.counter, await sha256(signed));
        return ok({
          accountId: credential.accountId,
          credentialId,
          credentialPublicKey: credential.publicKey,
          evidence: {
            authenticatorData: toBase64Url(authenticatorData),
            clientDataJSON: toBase64Url(clientDataJSON),
            signature: toBase64Url(signature),
            credentialId,
          },
        });
      },
    },
  });
  const member = async () => {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const registered = await registerMember(harness, { credentialPublicKey: COSE_ED25519(raw) });
    keys.set(registered.credentialId, { privateKey: pair.privateKey, counter: 0 });
    return registered;
  };
  return { harness, member };
}

const output = process.argv[2] ?? process.env["ARCHIVE_FIXTURE_OUTPUT"];
assert(output, "Pass the output directory as an argument or ARCHIVE_FIXTURE_OUTPUT");

const { harness, member } = await sampleHarness();
const { context } = harness;
const { storage } = context;
const day = () => today(context);
try {
  const { material } = await createAdministratorMaterial(toBase64Url(randomBytes(32)));
  await installAdministratorRecovery(context, material);
  const author = await member();
  const [alice, bruno] = [await member(), await member()];
  await storage.putProfile({
    accountId: author.accountId,
    handle: "autora",
    displayName: "Autora",
    bio: "Moradora do bairro.",
    website: "",
    contact: "autora@example.org",
    contactRelay: true,
    memberSince: day(),
  });
  await storage.putBlob("vault", author.accountId, "main", randomBytes(48), day(), null);
  await storage.putBlob("vault", author.accountId, "main", randomBytes(48), day(), 1);
  await storage.putBlob("draft", author.accountId, "rascunho", randomBytes(32), day(), "any");
  await storage.insertDeletedAccount(await context.secretBox.mac("deleted-account", randomBytes(32)));

  await ensureTicketEpochs(context);
  await nextBatch(harness);
  const { epochId } = (await currentEpoch(context))!;
  assert.equal(await storage.spendAdmission(randomBytes(32), epochId), true);
  assert.equal(await storage.spendAllowance(epochId, randomBytes(32), randomBytes(32)), "new");

  const open = await publish(harness, author, { slug: SLUG, title: TITLE, summary: SUMMARY });
  const purged = await publish(harness, author, { slug: "antiga", title: "Petição antiga", closesInDays: 5 });
  const removed = await publish(harness, author, { slug: "removida", title: "Petição removida" });
  for (const [signer, petition, name] of [
    [alice, open, "Alice Silva"],
    [bruno, open, "Bruno Costa"],
    [alice, purged, "Alice Silva"],
    [bruno, removed, "Bruno Costa"],
  ] as const)
    assert.equal((await sign(harness, signer, petition, { fullName: name })).ok, true);
  assert.equal((await withdraw(harness, alice, open)).result.ok, true);
  await retrieve(harness, author, open, "full");

  const carla = await member();
  await nextBatch(harness);
  const report = await reportBody(harness, carla, { petition: open.petitionId, slug: SLUG, reason: "spam" });
  assert.equal(
    (
      await fileReport(context, {
        ...report,
        petitionId: open.petitionId,
        reason: "spam",
        challenge: fromBase64Url(report.challenge),
      })
    ).ok,
    true,
  );
  const moderate = async (petitionId: string, change: Partial<ModerationRequest>) => {
    const current = (await storage.getPetition(petitionId))!;
    const result = await moderatePetition(context, {
      petitionId,
      action: "unpublish",
      category: "under-review",
      policyVersion: "1",
      expectedRevision: current.moderation.revision,
      note: "",
      credentialId: "administrator-credential",
      evidence: "{}",
      claim: noChallenge,
      ...change,
    });
    assert.equal(result.ok, true);
  };
  await moderate(open.petitionId, {});
  await moderate(open.petitionId, { action: "republish", category: null });
  const [filed] = await storage.listReports({ petitionId: open.petitionId });
  assert.equal(await storage.setReportStatus(filed!.id, "closed", day()), true);
  await moderate(removed.petitionId, { action: "block", category: "spam" });
  await moderate(removed.petitionId, { action: "remove", category: "spam" });

  assert.equal((await transition(harness, author, purged, { kind: "close" })).ok, true);
  for (const _ of [1, 2]) {
    harness.clock.advanceDays(1);
    assert((await runLifecycleSchedule(context)) > 0);
  }
  assert.equal((await storage.getPetition(purged.petitionId))?.state, "purged");
  await ensureTicketEpochs(context);
  await harness.closeSlot();

  const limits = await currentLimits(context);
  assert.equal(
    (
      await changeLimits(context, {
        values: { ...limits.values, exemptDomains: [...limits.values.exemptDomains, "correio.test"] },
        expectedRevision: limits.revision,
        credentialId: "administrator-credential",
        evidence: "{}",
        claim: noChallenge,
      })
    ).ok,
    true,
  );
  assert.equal((await sign(harness, carla, open, { fullName: "Carla Dias" })).ok, true);
  await member();

  const result = await exportInstance(harness.database.sql, output, { secret: SECRET });
  assert.deepEqual(result.findings, []);
  console.log(JSON.stringify(result.manifest.records, null, 1));
} finally {
  await harness.close();
}
