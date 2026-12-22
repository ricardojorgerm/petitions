// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Test actors: members, authors and signers driving the real client
 * protocol functions against the core services (no HTTP in between).
 */
import {
  blindTicket,
  deriveAccountId,
  deriveTicketTokenV2,
  fromBase64Url,
  importTicketPublicKey,
  keyringWriteKeyPair,
  randomBytes,
  recoveryAuthKeyPair,
  signKeyringWrite,
  toBase64Url,
  exportChallenge,
  publishChallenge,
  lifecycleChallenge,
  signingScope,
  type KeyringWriteBody,
} from "@petitions/crypto";
import { computeNullifier, identityCommitment, DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import { semaphoreArtifactPaths } from "@petitions/crypto/artifacts";
import {
  confirmExport,
  fetchExport,
  prepareExport,
  publishPetition,
  signBlinded,
  requestWithdrawalChallenge,
  requestReportChallenge,
  submitSignature,
  submitWithdrawal,
  today,
  currentEpoch,
  requestLifecycleNonce,
  authorTransition,
  moderatePetition,
  startRenewal,
  type AuthorTransition,
  type ModerationRequest,
  type RetrievalKind,
  type SubmissionRow,
  type PetitionDocument,
  type Session,
} from "@petitions/core";
import { buildSigningProof, buildReportProof, buildWithdrawalProof } from "../proofs.ts";
import { buildPetitionDocument, newPetitionKeyPair, sealAuthorRecord } from "@petitions/client/protocol/author.ts";
import { finalizeBlindedToken, prepareTicket } from "@petitions/client/protocol/ticket.ts";
import { sealSignerRecord, type SealedRecord } from "@petitions/client/protocol/record.ts";
import { submissionBody, type SubmissionBody } from "@petitions/client/protocol/submission-body.ts";
import { noChallenge, type TestHarness } from "./harness.ts";

export const artifacts = semaphoreArtifactPaths(DEFAULT_TREE_DEPTH);

export interface Member {
  accountId: string;
  credentialId: string;
  credentialPublicKey: Uint8Array;
  /** The account's master key: its keyring write key derives from it. */
  accountMasterKey: Uint8Array;
  identitySecret: Uint8Array;
  commitment: string;
}

/** `credentialPublicKey`: a real COSE key, for a caller that signs genuine assertions with it. */
export async function registerMember(
  harness: TestHarness,
  { credentialPublicKey = randomBytes(77) }: { credentialPublicKey?: Uint8Array } = {},
): Promise<Member> {
  const { storage } = harness.context;
  const accountId = await deriveAccountId(credentialPublicKey);
  const credentialId = toBase64Url(randomBytes(16));
  const day = today(harness.context);
  const accountMasterKey = randomBytes(32);
  await storage.insertAccount({ id: accountId, userHandle: randomBytes(16), createdDay: day });
  await storage.insertCredential({
    id: credentialId,
    accountId,
    publicKey: credentialPublicKey,
    counter: 0,
    transports: [],
    prfCapable: true,
    createdDay: day,
  });
  await storage.createKeyring({
    accountId,
    encryptedKeyring: randomBytes(64),
    passkeyWraps: { [credentialId]: "wrapped-kek" },
    recovery: { wrap: "wrapped-recovery", publicKey: (await recoveryAuthKeyPair(randomBytes(16))).publicKey },
    writePublicKey: (await keyringWriteKeyPair(accountMasterKey, accountId)).publicKey,
    updatedDay: day,
    revision: 1,
  });
  const identitySecret = randomBytes(32);
  const commitment = identityCommitment(identitySecret);
  // Admitted directly: the email step is exercised by the admission tests.
  await storage.insertCommitment({ groupId: "members", commitment });
  harness.credentials.set(credentialId, {
    credentialId,
    accountId,
    publicKey: credentialPublicKey,
  });
  return {
    accountId,
    credentialId,
    credentialPublicKey,
    accountMasterKey,
    identitySecret,
    commitment,
  };
}

/** A keyring update's request body, signed with the member's write key as the browser signs it. */
export async function signedKeyringWrite(
  member: Pick<Member, "accountId" | "accountMasterKey">,
  write: Omit<KeyringWriteBody, "accountId">,
): Promise<Omit<KeyringWriteBody, "accountId"> & { writeSignature: string }> {
  const keys = await keyringWriteKeyPair(member.accountMasterKey, member.accountId);
  const signature = await signKeyringWrite(keys, { accountId: member.accountId, ...write });
  return { ...write, writeSignature: toBase64Url(signature) };
}

export interface PublishedPetition {
  petitionId: string;
  slug: string;
  versionHash: Uint8Array;
  keys: Awaited<ReturnType<typeof newPetitionKeyPair>>;
  document: PetitionDocument;
  authorCiphertext: Uint8Array;
  /** The hashes of the author's record and statement that publication signs, as the export page reads them (hex). */
  authorEvidence: { authorCiphertextHash: string; authorStatementHash: string };
}

export async function publish(
  harness: TestHarness,
  author: Member,
  options: Parameters<typeof preparePublish>[2] = {},
): Promise<PublishedPetition> {
  const prepared = await preparePublish(harness, author, options);
  const result = await publishPetition(harness.context, prepared.request);
  if (!result.ok) throw new Error(`publish failed: ${result.error}`);
  return prepared.petition;
}

export async function preparePublish(
  harness: TestHarness,
  author: Member,
  options: {
    slug?: string;
    title?: string;
    summary?: string;
    closesInDays?: number;
    adhesionDays?: number;
    fields?: Record<string, unknown>;
    translations?: PetitionDocument["translations"];
    guestSignatures?: boolean;
    contact?: string;
  } = {},
) {
  const keys = await newPetitionKeyPair();
  const petitionId = crypto.randomUUID();
  const { document, versionHash, undertakingHash } = await buildPetitionDocument({
    petitionId,
    draft: {
      locale: "pt-PT",
      title: options.title ?? "Pelo direito à habitação acessível",
      summary: options.summary ?? "Pedimos à Assembleia Municipal que aja.",
      sections: [{ id: "pedido", title: "O pedido", body: "Texto do pedido." }],
      recipient: { name: "Assembleia Municipal de Lisboa" },
      signerFields: harness.region.fields,
      adhesionDays: options.adhesionDays ?? 30,
      authorDetails: { name: "Autora", description: "", contact: options.contact ?? "autora@example.org" },
      reopenAllowed: false,
      ...(options.translations ? { translations: options.translations } : {}),
      ...(options.guestSignatures ? { guestSignatures: true } : {}),
    },
    petitionPublicKey: keys.publicKey,
    author,
    undertaking: { version: harness.region.undertakingVersion, text: harness.region.undertakingText },
    regionPack: { id: harness.region.id, version: harness.region.version },
  });
  const sealed = await sealAuthorRecord({
    versionHash,
    petitionPublicKey: keys.publicKey,
    nullifier: computeNullifier(randomBytes(32), await signingScope(petitionId)),
    fields: options.fields ?? { fullName: "Ricardo Autor" },
  });
  const { sha256, toHex } = await import("@petitions/crypto");
  const statementHash = await sha256(sealed.authorStatement);
  const challenge = await publishChallenge(versionHash, undertakingHash, sealed.authorCiphertextHash, statementHash);
  const closesOn = new Date(harness.clock.now().getTime() + (options.closesInDays ?? 30) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const slug = options.slug ?? `peticao-${petitionId.slice(0, 8)}`;
  return {
    request: {
      accountId: author.accountId,
      document,
      authorCiphertext: sealed.authorCiphertext,
      authorStatement: sealed.authorStatement,
      assertion: harness.fakeAssertion(author.credentialId, challenge),
      slug,
      closesOn,
      goals: { milestones: [100, 1000] },
      privateKeyWraps: [{ wrapId: "amk", wrapped: "test-wrap" }],
    },
    petition: {
      petitionId,
      slug,
      versionHash,
      keys,
      document,
      authorCiphertext: sealed.authorCiphertext,
      authorEvidence: {
        authorCiphertextHash: toHex(sealed.authorCiphertextHash),
        authorStatementHash: toHex(statementHash),
      },
    },
  };
}

export async function groupCommitments(harness: TestHarness): Promise<string[]> {
  return (await harness.context.storage.listGroupLeaves("members")).map((leaf) => leaf.commitment);
}

export interface PreparedSignature {
  body: SubmissionBody;
  ticket: Awaited<ReturnType<typeof prepareTicket>>;
  sealed: SealedRecord;
}

/** Seal → ticket (signed directly here; the issuing routes have their own tests) → proof. Returns the body. */
export async function prepareSignature(
  harness: TestHarness,
  member: Member,
  petition: PublishedPetition,
  fields: Record<string, unknown>,
  commitments?: string[],
  matchTicket?: (token: Uint8Array) => Promise<boolean>,
): Promise<PreparedSignature> {
  const sealed = await sealSignerRecord(petition.keys.publicKey, petition.versionHash, fields);
  return prepareSignatureOf(harness, member, petition, sealed, commitments, matchTicket);
}

/** `prepareTicket` for a token that `matches`: only that one is blinded, as blinding is slow. */
async function prepareMatchingTicket(
  { epochId, epochPublicKeySpki }: Parameters<typeof prepareTicket>[0],
  matches: (token: Uint8Array) => Promise<boolean>,
): ReturnType<typeof prepareTicket> {
  for (;;) {
    const salt = randomBytes(32);
    const token = await deriveTicketTokenV2({ epochId, salt });
    if (await matches(token))
      return { epochId, salt, token, ...(await blindTicket(await importTicketPublicKey(epochPublicKeySpki), token)) };
  }
}

/** Ticket → proof for a sealed record. For one a signature already carried: the repeat only a modified client sends. */
export async function prepareSignatureOf(
  harness: TestHarness,
  member: Member,
  petition: PublishedPetition,
  sealed: SealedRecord,
  commitments?: string[],
  matchTicket?: (token: Uint8Array) => Promise<boolean>,
): Promise<PreparedSignature> {
  const epoch = await currentEpoch(harness.context);
  if (!epoch) throw new Error("no epoch");
  const ticketEpoch = {
    epochId: epoch.epochId,
    epochPublicKeySpki: epoch.keys.ticket.publicKeySpki,
  };
  const ticket = matchTicket ? await prepareMatchingTicket(ticketEpoch, matchTicket) : await prepareTicket(ticketEpoch);
  const blindSignature = await signBlinded(harness.context, epoch, ticket.blinded);
  if (!blindSignature) throw new Error("issuance failed");
  const ticketSignature = await finalizeBlindedToken(ticket, epoch.keys.ticket.publicKeySpki, blindSignature);
  const proof = await buildSigningProof(
    {
      identitySecret: member.identitySecret,
      commitments: commitments ?? (await groupCommitments(harness)),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts,
    },
    petition.petitionId,
    petition.versionHash,
    sealed.ciphertextHash,
    ticket.token,
  );
  return {
    ticket,
    sealed,
    body: submissionBody({
      petitionId: petition.petitionId,
      versionHash: petition.versionHash,
      ciphertext: sealed.ciphertext,
      ticket,
      ticketSignature,
      proof,
    }),
  };
}

export function submitBody(harness: TestHarness, body: PreparedSignature["body"]) {
  return submitSignature(harness.context, "member", {
    petitionId: body.petitionId,
    versionHash: fromBase64Url(body.versionHash),
    ciphertext: fromBase64Url(body.ciphertext),
    ticket: {
      epochId: body.ticket.epochId,
      salt: fromBase64Url(body.ticket.salt),
      randomizer: fromBase64Url(body.ticket.randomizer),
      signature: fromBase64Url(body.ticket.signature),
    },
    proof: structuredClone(body.proof),
  });
}

export async function sign(
  harness: TestHarness,
  member: Member,
  petition: PublishedPetition,
  fields: Record<string, unknown>,
) {
  return submitBody(harness, (await prepareSignature(harness, member, petition, fields)).body);
}

/** A member's withdrawal proof over `challenge`: a new one each time, since a proof is randomised. */
export async function proveWithdrawal(
  harness: TestHarness,
  member: Member,
  petition: PublishedPetition,
  challenge: Uint8Array,
) {
  return buildWithdrawalProof(
    {
      identitySecret: member.identitySecret,
      commitments: await groupCommitments(harness),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts,
    },
    petition.petitionId,
    petition.versionHash,
    challenge,
  );
}

export async function withdraw(harness: TestHarness, member: Member, petition: PublishedPetition) {
  const challenge = await requestWithdrawalChallenge(harness.context);
  const proof = await proveWithdrawal(harness, member, petition, challenge);
  return {
    challenge,
    proof,
    result: await submitWithdrawal(harness.context, {
      petitionId: petition.petitionId,
      challenge,
      proof,
    }),
  };
}

export async function retrieve(
  harness: TestHarness,
  author: Member,
  petition: PublishedPetition,
  kind: RetrievalKind = "full",
) {
  // A retrieval exports what the public log shows: the slot the signatures came in has closed.
  await harness.closeSlot();
  const prepared = await prepareExport(harness.context, author.accountId, petition.petitionId);
  if (!prepared.ok) throw new Error(prepared.error);
  const challenge = await exportChallenge(
    petition.petitionId,
    petition.versionHash,
    prepared.value.exportNo,
    kind,
    prepared.value.nonce,
  );
  const confirmed = await confirmExport(harness.context, {
    petitionId: petition.petitionId,
    kind,
    exportNo: prepared.value.exportNo,
    nonce: prepared.value.nonce,
    assertion: harness.fakeAssertion(author.credentialId, challenge),
  });
  if (!confirmed.ok) throw new Error(confirmed.error);
  const contents = await fetchExport(harness.context, confirmed.value.resumeToken, author.accountId);
  if (!contents.ok) throw new Error(contents.error);
  const submissions: SubmissionRow[] = [...contents.value.submissions];
  const notices = [...contents.value.notices];
  for (let next = contents.value.next; next;) {
    const page = await fetchExport(harness.context, confirmed.value.resumeToken, author.accountId, next);
    if (!page.ok) throw new Error(page.error);
    submissions.push(...page.value.submissions);
    notices.push(...page.value.notices);
    next = page.value.next;
  }
  return { ...contents.value, submissions, notices, resumeToken: confirmed.value.resumeToken };
}

export async function transition(
  harness: TestHarness,
  author: Member,
  petition: PublishedPetition,
  change: AuthorTransition,
) {
  const nonce = await requestLifecycleNonce(harness.context, petition.petitionId);
  const challenge = await lifecycleChallenge(petition.petitionId, change.kind, change, nonce);
  return authorTransition(
    harness.context,
    petition.petitionId,
    change,
    nonce,
    harness.fakeAssertion(author.credentialId, challenge),
  );
}

/** Publishes a root for the pending changes and closes its slot, so it is logged, as the scheduler would. */
export async function nextBatch(harness: TestHarness) {
  const { runGroupBatch } = await import("@petitions/core");
  const roots = await runGroupBatch(harness.context);
  await harness.closeSlot();
  return roots;
}

/**
 * Resolves once a transaction of the harness's schema is waiting for the adapter's advisory lock `kind`: proof that
 * what the test started is held up by it, with no sleep to guess how long that takes.
 */
export async function waitForLockWaiter(harness: TestHarness, kind: string): Promise<void> {
  const key = `${harness.database.schema}:${kind}`;
  for (let tries = 0; tries < 200; tries++) {
    const waiting = await harness.database.sql`
      select 1 from pg_locks
      where locktype = 'advisory' and not granted
        and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)`;
    if (waiting.length) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`nothing is waiting for the ${kind} lock`);
}

/** The first ticket epochs and group batch exist and their slot is closed: the members so far are in the public log. */
export async function openLog(harness: TestHarness) {
  const { ensureTicketEpochs } = await import("@petitions/core");
  await ensureTicketEpochs(harness.context);
  return nextBatch(harness);
}

/** The body a device posts to `/api/reports`: a fresh challenge and the member's proof for `slot`. */
export async function reportBody(
  harness: TestHarness,
  member: Member,
  report: { petition: string; reason?: string; details?: string; slot?: number; slug?: string },
  commitments?: string[],
) {
  const { challenge, day } = await requestReportChallenge(harness.context);
  const body = {
    petition: report.petition,
    reason: report.reason ?? "other",
    details: report.details ?? "",
    day,
    slot: report.slot ?? 0,
  };
  const proof = await buildReportProof(
    {
      identitySecret: member.identitySecret,
      commitments: commitments ?? (await groupCommitments(harness)),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts,
    },
    { ...body, slug: report.slug ?? report.petition },
    challenge,
  );
  return { ...body, challenge: toBase64Url(challenge), proof };
}

/**
 * A session cookie for `member`, verified `minutesAgo` with its passkey, or with the recovery code whose public key
 * is `recovery`, as the sign-in routes set it.
 */
export function sessionCookie(
  dependencies: { sessions: { encode(session: Session): string }; context: Pick<TestHarness["context"], "clock"> },
  member: Pick<Member, "accountId" | "credentialId">,
  { minutesAgo = 0, recovery }: { minutesAgo?: number; recovery?: string | undefined } = {},
): string {
  const now = dependencies.context.clock.now().getTime();
  return `s=${dependencies.sessions.encode({
    accountId: member.accountId,
    verifiedWith: recovery
      ? { kind: "recovery", recoveryPublicKey: recovery }
      : { kind: "passkey", credentialId: member.credentialId },
    userVerifiedAt: new Date(now - minutesAgo * 60_000),
    expiresAt: new Date(now + 3_600_000),
  })}`;
}

/** The administrator removes `petition` for spam, as signed by `by`, with `overrides` over that request. */
export function removePetition(
  harness: TestHarness,
  petition: Pick<PublishedPetition, "petitionId">,
  by: Pick<Member, "credentialId">,
  overrides: Partial<ModerationRequest> = {},
) {
  return moderatePetition(harness.context, {
    petitionId: petition.petitionId,
    action: "remove",
    category: "spam",
    policyVersion: "1",
    expectedRevision: 0,
    note: "",
    credentialId: by.credentialId,
    evidence: "{}",
    claim: noChallenge,
    ...overrides,
  });
}

/** The administrator opens a new group generation, as `renew` in the admin page does. */
export function renew(harness: TestHarness, { overlapDays = 30, closeAtSize = null as number | null } = {}) {
  return startRenewal(harness.context, {
    overlapDays,
    closeAtSize,
    credentialId: "admin",
    evidence: "{}",
    claim: noChallenge,
  });
}
