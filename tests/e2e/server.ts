// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * End-to-end test server: the real app in-process on a throwaway schema,
 * with a capture mailer, a controllable clock and test-only hooks under
 * /__test (never mounted by main.ts).
 */
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  createScratchNode,
  createSplitPublication,
  type PlacementRule,
  type ScratchNode,
} from "@petitions/adapter-postgres";
import { createTestDatabase } from "@petitions/adapter-postgres/testing";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import {
  queueSubmissionsLogEntry,
  installAdministratorRecovery,
  MODERATION_POLICY_VERSION,
  moderatePetition,
  parseSiteConfig,
  runGroupBatch,
  schedulerTick,
  sendDueEmails,
  startRenewal,
  today,
} from "@petitions/core";
import { deriveTicketTokenV2, fromBase64Url, randomBytes, sha256, toBase64Url, toHex } from "@petitions/crypto";
import { boundProof, sealStatement } from "@petitions/core/statement";
import { semaphoreArtifactPaths } from "@petitions/crypto/artifacts";
import { portugal } from "@petitions/region-pt";
import { DEFAULT_TREE_DEPTH, identityCommitment } from "@petitions/crypto/semaphore-identity";
import { createApp } from "../../apps/server/src/app.ts";
import { sriHash } from "../../apps/server/src/build/sri.ts";
import { attachSplitPublication, buildDependencies } from "../../apps/server/src/dependencies.ts";
import { linkOverHttp, serveLink } from "../../apps/server/src/scratch/link.ts";
import { createAdministratorMaterial } from "../../apps/server/src/admin-material.ts";
import { exportInstance, importArchive } from "../../apps/server/src/archive/instance-archive.ts";
import example from "../../config/site.example.ts";

import { sealSignerRecord } from "../../apps/client/src/protocol/record.ts";
import { buildSigningProof } from "@petitions/test-helpers/proofs";
import { leaseScratchJournal } from "@petitions/test-helpers/integration/scratch-journals";
import { memorySharedFiles } from "@petitions/test-helpers/integration/shared-files";

const port = Number(process.env["E2E_PORT"] ?? 3200);
// A second instance for the move test: another host name (a *.localhost name is a different relying-party id), the
// first instance's server secret and clock, and its exported data imported before anything starts.
const host = process.env["E2E_ORIGIN_HOST"] ?? "localhost";
const origin = `http://${host}:${port}`;
const importing = process.env["E2E_IMPORT_ARCHIVE"];
const serverSecret = process.env["E2E_SERVER_SECRET"]
  ? fromBase64Url(process.env["E2E_SERVER_SECRET"])
  : randomBytes(32);
let offset = process.env["E2E_CLOCK_NOW"] ? Date.parse(process.env["E2E_CLOCK_NOW"]) - Date.now() : 0;
const clock = { now: () => new Date(Date.now() + offset) };

/**
 * The hooks move this server's clock ahead of the browser's, while the browser picks its ticket epoch by its own
 * clock. A run near an epoch boundary would see "epoch-changed" by time of day, so the epoch length here is the
 * first, from a week up, that leaves at least five days before the next boundary.
 */
const DAY = 86_400_000;
let ticketEpochIssuanceDays = 7;
while (DAY * ticketEpochIssuanceDays - (Date.now() % (DAY * ticketEpochIssuanceDays)) < 5 * DAY)
  ticketEpochIssuanceDays++;

const config = parseSiteConfig({
  ...example,
  site: { ...example.site, origin, rpId: host },
  anonymityFloor: 2,
  // The identified window is a setting, off by default; on here so its rules stay tested.
  windows: {
    ...example.windows,
    ticketEpochIssuanceDays,
    identifiedWindowHours: 6,
    submitDelaySeconds: { min: 0, max: 0 },
  },
  submission: { ...example.submission, responseFloorMilliseconds: 300 },
  // Every test person comes from 127.0.0.1: one address here stands for many people.
  // The lowest proof of work: the browser still solves it, in a few hundredths of a second.
  rateLimits: { ...example.rateLimits, requestsPerIpPerMinute: 2_000, proofOfWorkBits: 1 },
});
const database = await createTestDatabase();
if (importing) await importArchive(database.sql, importing, { secret: serverSecret });
const mailer = createCaptureMailer();
const dependencies = await buildDependencies({
  config,
  region: portugal,
  storage: database.storage,
  serverSecret,
  mailer,
  clock,
  sharedFiles: memorySharedFiles(),
});
const splitStorage = process.env["E2E_SPLIT_STORAGE"] === "1";
const cutover = process.env["E2E_SCRATCH_CUTOVER"] === "1";
if (cutover && !splitStorage) throw new Error("scratch cutover E2E requires split storage");
// Each node's journal in a Valkey database of its own; leaseScratchJournal refuses without SCRATCH_VALKEY_TEST_URL.
const journals = splitStorage ? await Promise.all((cutover ? [0, 1] : [0]).map(() => leaseScratchJournal())) : [];
// With a second journal, two nodes over the real link: this server, and one more. Every shard is on this server's
// node until a test asks for one on the other.
const box = dependencies.context.secretBox;
const nodeAddresses = ["127.0.0.1:" + (port + 100), "127.0.0.1:" + (port + 101)] as const;
const onOtherNode = new Set<number>();
const nodeIds: string[] = [];
const place: PlacementRule = () =>
  new Map(Array.from({ length: 18 }, (_, shard) => [shard, [nodeIds[onOtherNode.has(shard) ? 1 : 0]!]]));
const linked = (address: string) => ({ address, transport: linkOverHttp(box), place });
const split = journals[0]
  ? await createSplitPublication({
      main: database.sql,
      journal: journals[0].url,
      context: dependencies.context,
      ...(cutover ? linked(nodeAddresses[0]) : {}),
    })
  : undefined;
let otherNode: ScratchNode | undefined;
/** The other node answers on the link from now on, until the listener returned is closed. */
const answerAsOtherNode = () =>
  serveLink({ hostname: "127.0.0.1", port: port + 101, box, answer: (call) => otherNode!.answer(call) });
let otherLink: ReturnType<typeof serveLink> | undefined;
if (split && journals[1]) {
  serveLink({ hostname: "127.0.0.1", port: port + 100, box, answer: split.node.answer });
  otherNode = await createScratchNode({
    main: database.sql,
    journal: journals[1].url,
    context: dependencies.context,
    copies: 1,
    alert: console.warn,
    ...linked(nodeAddresses[1]),
  });
  nodeIds.push(split.node.id, otherNode.id);
  otherLink = answerAsOtherNode();
}
if (split) attachSplitPublication(dependencies, split);
// A stand-in automated check: findings set by a hook, and hides through the host's one allowed action.
const findings = new Map<string, { category: "spam"; summary: string; confidence: number; day: string }[]>();
// A module's own list for the queue: petitions marked by a hook, until a person takes them off it.
const marked = new Set<string>();
dependencies.moderationChecks = {
  signals: async (petitionId) => findings.get(petitionId) ?? [],
  status: async () => ({ label: "test checks", healthy: true, lastRun: null, hiddenToday: 0 }),
  lists: async (locale) => [
    {
      id: "marked",
      title: locale.startsWith("pt") ? "Lista de teste" : "Test list",
      help: "",
      items: [...marked].map((petitionId) => ({ petitionId, note: "test note" })),
    },
  ],
  dismiss: async (_listId, petitionIds) => {
    for (const id of petitionIds) marked.delete(id);
  },
};
const app = createApp(dependencies, (line) => console.error(line));

// An established site: three logged members meet the anonymity floor (2); members join only through the email step.
if (!importing) {
  for (let index = 0; index < 3; index++)
    await database.storage.insertCommitment({ groupId: "members", commitment: identityCommitment(randomBytes(32)) });
  await runGroupBatch(dependencies.context);
  offset += config.windows.slotMinutes * 60_000;
  await runGroupBatch(dependencies.context);
}

const hooks = new Hono();
if (split && otherNode) {
  const other = otherNode;
  hooks.post("/scratch-place-ticket", async (c) => {
    const { epochId, salt } = await c.req.json<{ epochId: string; salt: string }>();
    const token = await deriveTicketTokenV2({ epochId, salt: fromBase64Url(salt) });
    onOtherNode.add((await sha256(token))[0]! >>> 4);
    // Each node's step in turn until neither finds anything to do: the ticket's shard is then on the other node.
    for (let turn = 0; turn < 12; turn++) {
      const rounds = [await split.node.reconcile(), await other.reconcile()];
      if (!rounds.some((round) => round.progressed)) break;
    }
    return c.json({ ready: true });
  });
  // The other node stops answering, as while its server restarts, and answers again.
  hooks.post("/scratch-owner-away", async (c) => {
    otherLink?.closeAllConnections();
    await new Promise((resolve) => otherLink?.close(resolve));
    return c.json({ away: true });
  });
  hooks.post("/scratch-owner-back", (c) => {
    otherLink = answerAsOtherNode();
    return c.json({ back: true });
  });
}
// A stand-in deployment module, whose code says on the page whose profile it was given.
const MODULE = "document.documentElement.dataset.module = document.documentElement.dataset.ownProfile;";
hooks.get("/module.js", (c) => c.body(MODULE, 200, { "content-type": "text/javascript" }));
hooks.post("/module", async (c) => {
  const { on } = await c.req.json<{ on: boolean }>();
  dependencies.pageExtensions = on ? [{ script: { src: "/__test/module.js", integrity: sriHash(MODULE) } }] : [];
  return c.json({ ok: true });
});
hooks.post("/advance", async (c) => {
  offset += Number(c.req.query("minutes") ?? "0") * 60_000;
  return c.json({ now: clock.now().toISOString() });
});
hooks.post("/tick", async (c) => {
  const report = await schedulerTick(dependencies.context);
  return c.json({ ...report, emails: await sendDueEmails(dependencies.context, mailer) });
});
/** Publishes pending group changes, then moves past the slot so it and every queued log entry are logged. */
hooks.post("/batch", async (c) => {
  const roots = (await runGroupBatch(dependencies.context)).length;
  offset += config.windows.slotMinutes * 60_000;
  await runGroupBatch(dependencies.context);
  if (split) await split.publish(dependencies.context);
  return c.json({ roots });
});
/** What `pnpm instance:export` does from a shell, on this instance's database (the move test). */
hooks.post("/export", async (c) => {
  const result = await exportInstance(database.sql, c.req.query("dir") ?? "", { secret: serverSecret });
  return c.json({
    findings: result.findings,
    digest: result.manifest.digest,
    secret: toBase64Url(serverSecret),
    now: clock.now().toISOString(),
  });
});
hooks.get("/emails", (c) => c.json(mailer.messages));
hooks.get("/reports", async (c) =>
  c.json(
    (await dependencies.context.storage.listReports({})).map(({ petitionSlug, reason, details }) => ({
      petitionSlug,
      reason,
      details,
    })),
  ),
);
/** Starts a group renewal as the administrator's passkey-bound action would, with no challenge to use up. */
hooks.post("/renew", async (c) =>
  c.json(
    await startRenewal(dependencies.context, {
      overlapDays: Number(c.req.query("days") ?? "365"),
      closeAtSize: null,
      credentialId: "e2e",
      evidence: "{}",
      claim: async () => true,
    }),
  ),
);

/** Takes a petition out of public view (or republishes it with `?action=republish`), with no challenge to use up. */
hooks.post("/unpublish", async (c) => {
  const petition = (await database.storage.getPetitionBySlug(c.req.query("slug") ?? ""))!;
  const action = c.req.query("action") === "republish" ? "republish" : "unpublish";
  return c.json(
    await moderatePetition(dependencies.context, {
      petitionId: petition.id,
      action,
      category: action === "unpublish" ? "under-review" : null,
      policyVersion: MODERATION_POLICY_VERSION,
      expectedRevision: petition.moderation.revision,
      note: "",
      credentialId: "e2e",
      evidence: "{}",
      claim: async () => true,
    }),
  );
});

hooks.get("/dump", async (c) => {
  // The dump includes every table in the test schema listed in the database catalog.
  const tables = await database.sql<{ name: string }[]>`
    select tablename as name from pg_tables where schemaname = ${database.schema}`;
  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables) dump[name] = await database.sql.unsafe(`select * from ${name}`);
  return c.json(
    JSON.parse(
      JSON.stringify(dump, (_key, value: unknown) =>
        value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value,
      ),
    ),
  );
});

hooks.post("/automated-hide", async (c) => {
  const petition = await database.storage.getPetitionBySlug(c.req.query("slug") ?? "");
  if (!petition) return c.json({ error: "not-found" }, 404);
  findings.set(petition.id, [
    { category: "spam", summary: "Looks like advertising.", confidence: 0.95, day: today(dependencies.context) },
  ]);
  return c.json(
    await dependencies.hideForReview({
      petitionId: petition.id,
      category: "spam",
      expectedRevision: petition.moderation.revision,
      checkId: "e2e",
    }),
  );
});
hooks.post("/mark", async (c) => {
  const petition = await database.storage.getPetitionBySlug(c.req.query("slug") ?? "");
  if (!petition) return c.json({ error: "not-found" }, 404);
  marked.add(petition.id);
  return c.json({ ok: true });
});
// What `pnpm admin:recovery-code` does from a shell.
hooks.post("/admin-code", async (c) => {
  const accountId = (await database.storage.getAdministrator())?.accountId ?? toBase64Url(randomBytes(32));
  const { material, code } = await createAdministratorMaterial(accountId);
  await installAdministratorRecovery(dependencies.context, material);
  return c.json({ code });
});

// Encrypted fixtures for the review UI.
hooks.post("/review-fixture", async (c) => {
  const petition = await database.storage.getPetition(c.req.query("petition") ?? "");
  if (!petition) return c.json({ error: "not-found" }, 404);
  // The printed list uses the server's day.
  const day = today(dependencies.context);
  // One member's two signatures, with proofs the author's browser verifies: the review groups them as one account.
  const identitySecret = randomBytes(32);
  const prover = {
    identitySecret,
    commitments: [identityCommitment(identitySecret)],
    treeDepth: DEFAULT_TREE_DEPTH,
    artifacts: semaphoreArtifactPaths(DEFAULT_TREE_DEPTH),
  };
  await database.storage.transaction(async (tx) => {
    for (const name of ["Ana Exemplo", "Bruno Modelo"]) {
      const sealed = await sealSignerRecord(petition.petitionPublicKey, petition.currentVersionHash, {
        fullName: name,
        identityDocument: { type: "cc", number: "123456789ZZ1" },
      });
      const token = randomBytes(32);
      const proof = await buildSigningProof(
        prover,
        petition.id,
        petition.currentVersionHash,
        sealed.ciphertextHash,
        token,
      );
      const statement = await sealStatement(petition.petitionPublicKey, petition.currentVersionHash, {
        kind: "signature",
        signer: "member",
        data: {
          ciphertextHash: toHex(sealed.ciphertextHash),
          ticketToken: toBase64Url(token),
          proof: boundProof(proof),
        },
      });
      await tx.insertSubmission({
        id: crypto.randomUUID(),
        petitionId: petition.id,
        versionHash: petition.currentVersionHash,
        ciphertext: sealed.ciphertext,
        sealedStatement: statement,
        submissionHash: randomBytes(32),
        exportNo: null,
        receivedDay: day,
      });
      await queueSubmissionsLogEntry(dependencies.context, tx, petition.id, sealed.ciphertextHash);
    }
  });
  return c.json({ ok: true });
});

// Like main.ts: ticket epochs and the first group batch exist before the first request. Then the slot
// closes, so the keys are in the public log.
await schedulerTick(dependencies.context);
offset += config.windows.slotMinutes * 60_000;
await runGroupBatch(dependencies.context);

if (split) await split.publish(dependencies.context);

const root = new Hono();
root.route("/__test", hooks);
root.route("/", app);
serve({ fetch: root.fetch, port, hostname: "127.0.0.1" }, () => console.log(`e2e server on ${origin}`));
process.on("SIGTERM", async () => {
  await Promise.allSettled([split?.node.close(), otherNode?.close()]);
  await Promise.all(journals.map((journal) => journal.release()));
  await database.drop();
  process.exit(0);
});
