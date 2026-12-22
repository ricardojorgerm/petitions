// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Opening a list: each sealed row is opened with the petition key and set aside with a reason or kept, in chunks that
 * keep only capped values. Each withdrawal notice is opened and counted only when what it withdraws is proven, by
 * the signer's proof or a guest's secret. Every distinct record keeps its row, in the order served: counted, withdrawn
 * or not counted.
 */
import { createTranslator } from "@petitions/core/i18n";
import {
  GUEST_WITHDRAWAL_TAG_ID,
  RECORD_SIGNER_ID,
  type FieldDefinition,
  type Signer,
} from "@petitions/core/field-model";
import {
  bytesToBigInt,
  fromBase64Url,
  fromHex,
  guestWithdrawalTag,
  RecordError,
  sha256,
  signingMessage,
  signingScope,
  toHex,
  withdrawalMessage,
} from "@petitions/crypto";
import type { SignerRecord } from "@petitions/core";
import { siteFetch } from "../site-fetch.ts";
import type { BoundProof, SignatureStatement, WithdrawalStatement } from "@petitions/core/statement";
import { openSignerRecord } from "../../protocol/record.ts";
import { MAX_SEALED_BYTES, openStatement } from "../../protocol/statement.ts";
import { checkOpenedRecordShape, type SetAsideReason } from "../../delivery/record-shape.ts";
import {
  asJob,
  checkpoint,
  closeRows,
  ListRefused,
  renderState,
  type CanvasFactory,
  type ListRow,
  type OpenedRow,
  type ProofCheck,
} from "./jobs.ts";

export interface OpenRequest {
  type: "open";
  /**
   * Hashes authenticated by the publication assertion and transparency chain: the author's row is the one whose
   * record and statement they name, whatever any statement says.
   */
  authorEvidence: { authorCiphertextHash: string; authorStatementHash: string };
  privateKey: Uint8Array;
  versionHash: Uint8Array;
  submissions: {
    ciphertext: Uint8Array;
    sealedStatement: Uint8Array;
    receivedDay: string;
  }[];
  notices: { sealedStatement: Uint8Array }[];
  /** Where the rest of the list is fetched from: each page names the next. */
  nextPage?: string;
  petitionId: string;
  /** The authenticated document accepts guest signatures: only then do guest rows and notices count. */
  guestSignatures: boolean;
  fields: FieldDefinition[];
  locale: string;
  messages: Record<string, string>;
  exportNo: number;
}

export interface OpenResult {
  /** Signatures counted: neither withdrawn nor set aside. */
  opened: number;
  withdrawnCount: number;
  /** Rows not counted, by reason. */
  setAside: { ciphertextHash: string; reason: SetAsideReason }[];
  unreadableNotices: number;
  /** Notices without a valid proof from the signer: not applied. */
  uncheckedNotices: number;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const CHUNK = 500;

type Submission = OpenRequest["submissions"][number];
type SealedPage = Pick<OpenRequest, "submissions" | "notices">;

interface ListPage {
  submissions: (Omit<Submission, "ciphertext" | "sealedStatement"> & { ciphertext: string; sealedStatement: string })[];
  notices: { sealedStatement: string }[];
  next: string | null;
}

async function fetchPage(url: string): Promise<ListPage> {
  const response = await siteFetch(url, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
  const page = (await response.json().catch(() => ({}))) as ListPage & { error?: string };
  if (!response.ok) throw new ListRefused(page.error ?? "generic");
  return page;
}

/**
 * The request's rows, then the list's pages, each fetched while the one before is opened: at most two pages of
 * sealed rows are held at once, whatever the list's length.
 */
async function* listPages(request: OpenRequest): AsyncGenerator<SealedPage> {
  let page: SealedPage = { submissions: request.submissions, notices: request.notices };
  let next = request.nextPage;
  for (;;) {
    const following = next ? fetchPage(next) : undefined;
    following?.catch(() => undefined);
    yield page;
    if (!following) return;
    const fetched = await following;
    page = {
      submissions: fetched.submissions.map((row) => ({
        ...row,
        ciphertext: fromBase64Url(row.ciphertext),
        sealedStatement: fromBase64Url(row.sealedStatement),
      })),
      notices: fetched.notices.map((notice) => ({ sealedStatement: fromBase64Url(notice.sealedStatement) })),
    };
    next = fetched.next ?? undefined;
  }
}

/**
 * The row's signer, when every source agrees. The published author hashes say whether the row is the author's; the
 * record's `_signer`, sealed by the signer's browser (which the site cannot alter), and the statement's, the site's
 * claim, must both name that signer; and the record carries a guest tag if and only if it is a guest's. The shapes
 * of both app fields, and the tag only where guests are taken, are checked with the answers'.
 */
function rowSigner(
  request: OpenRequest,
  ciphertextHash: string,
  fields: Record<string, unknown>,
  statement: SignatureStatement,
): Signer | undefined {
  const signer = fields[RECORD_SIGNER_ID] as Signer | undefined;
  const agrees =
    statement.data.ciphertextHash === ciphertextHash &&
    statement.signer === signer &&
    (signer === "author") === (ciphertextHash === request.authorEvidence.authorCiphertextHash) &&
    Object.hasOwn(fields, GUEST_WITHDRAWAL_TAG_ID) === (signer === "guest");
  return agrees ? signer : undefined;
}

/** Opens one row: set aside (with a reason) or opened. */
async function openRow(
  request: OpenRequest,
  submission: OpenRequest["submissions"][number],
  ciphertextHash: string,
): Promise<
  | { row: OpenedRow; verifies?: () => Promise<boolean> }
  | { setAside: { ciphertextHash: string; reason: SetAsideReason } }
> {
  if (
    request.authorEvidence.authorCiphertextHash === ciphertextHash &&
    toHex(await sha256(submission.sealedStatement)) !== request.authorEvidence.authorStatementHash
  )
    throw new ListRefused("list-integrity");
  if (submission.ciphertext.length > MAX_SEALED_BYTES) return { setAside: { ciphertextHash, reason: "too-large" } };
  let record: SignerRecord;
  try {
    record = await openSignerRecord(request.privateKey, request.versionHash, submission.ciphertext);
  } catch (error) {
    // The author's own record, authenticated by the publication, opens unless this is not the petition's key.
    if (!(error instanceof RecordError) && ciphertextHash === request.authorEvidence.authorCiphertextHash)
      throw new ListRefused("list-integrity");
    const reason = !(error instanceof RecordError)
      ? "unreadable"
      : error.code === "version"
        ? "wrong-version"
        : error.code === "envelope"
          ? "malformed"
          : "unreadable";
    return { setAside: { ciphertextHash, reason } };
  }
  let statement: SignatureStatement | "other-version" | undefined;
  try {
    statement = await openStatement(request.privateKey, request.versionHash, submission.sealedStatement, "signature");
  } catch {
    return { setAside: { ciphertextHash, reason: "unreadable" } };
  }
  const shape = checkOpenedRecordShape(request.fields, record.fields, request.guestSignatures);
  if (!shape.ok) return { setAside: { ciphertextHash, reason: shape.reason } };
  if (statement === "other-version") return { setAside: { ciphertextHash, reason: statement } };
  const signer = statement && rowSigner(request, ciphertextHash, shape.fields, statement);
  if (!statement || !signer) return { setAside: { ciphertextHash, reason: "malformed" } };
  return {
    ...(statement.signer === "member" && {
      verifies: async () =>
        memberProofVerifies(
          request,
          statement.data.proof,
          await signingMessage(request.versionHash, fromHex(ciphertextHash), fromBase64Url(statement.data.ticketToken)),
        ),
    }),
    row: {
      ciphertextHash,
      handle:
        statement.signer === "guest"
          ? `guest:${String(shape.fields[GUEST_WITHDRAWAL_TAG_ID])}`
          : `${statement.signer}:${statement.data.proof.nullifier}`,
      signer,
      fields: shape.fields,
    },
  };
}

export function openRows(request: OpenRequest, canvas: CanvasFactory): Promise<OpenResult> {
  return asJob(() => openRowsJob(request, canvas));
}

async function openRowsJob(request: OpenRequest, canvas: CanvasFactory): Promise<OpenResult> {
  try {
    closeRows();
    const t = createTranslator(request.locale, request.messages);
    const served: Awaited<ReturnType<typeof openRow>>[] = [];
    const proofs = new Map<OpenedRow, () => Promise<boolean>>();
    const seen = new Set<string>();
    const withdrawals: Withdrawals = { withdrawn: new Set(), unreadableNotices: 0, uncheckedNotices: 0 };
    for await (const { submissions, notices } of listPages(request)) {
      for (let start = 0; start < submissions.length; start += CHUNK) {
        checkpoint();
        for (const submission of submissions.slice(start, start + CHUNK)) {
          const ciphertextHash = toHex(await sha256(submission.ciphertext));
          // Identical records are one signer's: the first copy served stands for them all, in one row.
          if (!seen.has(ciphertextHash)) {
            seen.add(ciphertextHash);
            const opened = await openRow(request, submission, ciphertextHash);
            served.push(opened);
            if ("row" in opened && opened.verifies) proofs.set(opened.row, opened.verifies);
          }
          // Only the capped, parsed values are kept, never the ciphertext.
          submission.ciphertext = new Uint8Array();
          submission.sealedStatement = new Uint8Array();
        }
        await tick();
      }
      await openNotices(request, notices, withdrawals);
    }
    // The publication names the author's signature: a list without it is not this petition's.
    const authorAt = served.findIndex((entry) => "row" in entry && entry.row.signer === "author");
    if (authorAt < 0) throw new ListRefused("list-integrity");
    const { withdrawn, unreadableNotices, uncheckedNotices } = withdrawals;
    // A member's nullifier matters only for matching a withdrawal: only a row a verified withdrawal names has its proof
    // verified; one that fails is set aside rather than withdrawn.
    const failed = new Set<OpenedRow>();
    for (const [row, verifies] of proofs) {
      checkpoint();
      if (withdrawn.has(row.handle) && !(await verifies())) failed.add(row);
    }
    // The author cannot withdraw the publication's own signature.
    const isWithdrawn = (row: OpenedRow) => row.signer !== "author" && withdrawn.has(row.handle);
    const rows = served.map((entry): ListRow => {
      if (!("row" in entry)) return { state: "not-counted", ...entry.setAside };
      const { ciphertextHash, fields } = entry.row;
      if (failed.has(entry.row)) return { state: "not-counted", ciphertextHash, reason: "malformed", fields };
      return isWithdrawn(entry.row) ? { state: "withdrawn", fields } : { state: "counted", fields };
    });
    checkpoint();
    renderState.measuringFactory = canvas;
    renderState.opened = {
      unreadableNotices,
      uncheckedNotices,
      rows,
      // The log opens with it, unless the publication interval was shortened just after publishing.
      authorFirst: authorAt === 0,
      fields: request.fields,
      t,
      petitionId: request.petitionId,
      exportNo: request.exportNo,
    };
    return {
      opened: rows.filter((row) => row.state === "counted").length,
      withdrawnCount: rows.filter((row) => row.state === "withdrawn").length,
      // Codes and reasons only: the page never receives a signer's values.
      setAside: rows.flatMap((row) =>
        row.state === "not-counted" ? [{ ciphertextHash: row.ciphertextHash, reason: row.reason }] : [],
      ),
      unreadableNotices,
      uncheckedNotices,
    };
  } finally {
    request.privateKey.fill(0);
  }
}

interface Withdrawals {
  withdrawn: Set<string>;
  unreadableNotices: number;
  uncheckedNotices: number;
}

/** Retains only verified handles and counts between pages. */
async function openNotices(
  request: OpenRequest,
  notices: SealedPage["notices"],
  withdrawals: Withdrawals,
): Promise<void> {
  for (const [index, notice] of notices.entries()) {
    if (index % 32 === 0) await tick();
    checkpoint();
    let opened: WithdrawalStatement | "other-version" | undefined;
    try {
      opened = await openStatement(request.privateKey, request.versionHash, notice.sealedStatement, "withdrawal");
    } catch {
      withdrawals.unreadableNotices++;
      continue;
    } finally {
      notice.sealedStatement = new Uint8Array();
    }
    // Opened, but not a notice this release reads: counted with those that cannot be checked.
    if (!opened || opened === "other-version") {
      withdrawals.uncheckedNotices++;
      continue;
    }
    // Once a withdrawal has been verified, another notice for it cannot change the result.
    if (opened.signer === "member" && withdrawals.withdrawn.has(`member:${opened.data.proof.nullifier}`)) continue;
    const handle = await noticeHandle(request, opened);
    if (handle === undefined) withdrawals.uncheckedNotices++;
    else withdrawals.withdrawn.add(handle);
  }
}

/** Sets how members' proofs are checked (the delivery-list worker's verifier). Without one, no member's proof verifies. */
export function useProofCheck(check: ProofCheck): void {
  renderState.proofCheck = check;
}

/**
 * Whether a member statement's proof verifies for this petition and `message`, the one the author's browser
 * recomputed: a signature's from the version, the row's record and its ticket token; a withdrawal's from the
 * petition, the version and its challenge. The scope is the petition's signing scope for both, so a proof the site
 * moved to another row, ticket or challenge, or whose nullifier or root it relabelled, does not verify.
 */
async function memberProofVerifies(request: OpenRequest, bound: BoundProof, message: Uint8Array): Promise<boolean> {
  if (!renderState.proofCheck) return false;
  const scope = await signingScope(request.petitionId);
  const { kind: _kind, ...fields } = bound;
  const proof = { ...fields, message: bytesToBigInt(message).toString(), scope: bytesToBigInt(scope).toString() };
  try {
    return await renderState.proofCheck(proof, { message, scope, treeDepth: proof.merkleTreeDepth });
  } catch {
    return false;
  }
}

/**
 * The petition tag a notice withdraws, or undefined if it does not count. A guest's secret is its own proof, on a
 * petition that takes guests: it withdraws the row whose sealed tag is `guestWithdrawalTag(petitionId, w)`. A
 * member's own proof must verify for the challenge it answered, and the nullifier it withdraws is the proof's own:
 * the proof binds it to the signer's secret, whatever group it used, so nobody without that secret (the site
 * included) can make a notice that removes a signature.
 */
async function noticeHandle(request: OpenRequest, statement: WithdrawalStatement): Promise<string | undefined> {
  if (statement.signer === "guest") {
    if (!request.guestSignatures) return undefined;
    return `guest:${toHex(await guestWithdrawalTag(request.petitionId, fromBase64Url(statement.data.proof.secret)))}`;
  }
  const { data } = statement;
  const message = await withdrawalMessage(request.petitionId, request.versionHash, fromBase64Url(data.challenge));
  return (await memberProofVerifies(request, data.proof, message)) ? `member:${data.proof.nullifier}` : undefined;
}
