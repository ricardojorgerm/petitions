// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Rows as the site and the author seal them, for tests that open a list, the open request the export page passes
 * the worker, and the list's whole file drawn from it.
 */
import { sha256, toBase64Url, toHex } from "@petitions/crypto";
import { sealStatement, type BoundProof } from "@petitions/core/statement";
import { sealAuthorRecord } from "../src/protocol/author.ts";
import {
  drawFilePage,
  layoutPages,
  type CanvasFactory,
  type LayoutRequest,
  type LayoutResult,
  type OpenRequest,
} from "../src/workers/render-core.ts";

/** A member's proof in a statement, for a review whose proof check is a stub. */
export const stubProof = (nullifier: string): BoundProof => ({
  kind: "semaphore",
  merkleTreeRoot: "1",
  merkleTreeDepth: 20,
  nullifier,
  points: Array(8).fill("1") as BoundProof["points"],
});

/** A member's signature statement for the record whose hash (hex) is `ciphertextHash`, with a stub proof. */
export function memberStatement(
  publicKey: Uint8Array,
  versionHash: Uint8Array,
  ciphertextHash: string,
  nullifier = "1",
): Promise<Uint8Array> {
  return sealStatement(publicKey, versionHash, {
    kind: "signature",
    signer: "member",
    data: { ciphertextHash, ticketToken: toBase64Url(new Uint8Array(32)), proof: stubProof(nullifier) },
  });
}

/** A canvas stand-in for Node: drawing calls do nothing, text is 10 units per character, a page is one white pixel. */
export const fakeCanvas: CanvasFactory = {
  create() {
    const context = new Proxy(
      { measureText: (text: string) => ({ width: text.length * 10 }) },
      { get: (target, key) => (key in target ? target[key as "measureText"] : () => undefined), set: () => true },
    );
    return {
      context: context as never,
      pixels: () => ({ data: new Uint8ClampedArray(4).fill(255), width: 1, height: 1 }),
      toPng: async () => new Blob(["png"]),
    };
  },
};

/** The author's row, sealed as at publication, and the publication's evidence for it. */
export async function authorRow(
  publicKey: Uint8Array,
  versionHash: Uint8Array,
  fields: Record<string, unknown>,
  row: { receivedDay: string; exportNo: number; nullifier?: string },
) {
  const sealed = await sealAuthorRecord({
    petitionPublicKey: publicKey,
    versionHash,
    nullifier: row.nullifier ?? "9",
    fields,
  });
  return {
    submission: {
      ciphertext: sealed.authorCiphertext,
      sealedStatement: sealed.authorStatement,
      receivedDay: row.receivedDay,
      exportNo: row.exportNo,
    },
    authorEvidence: {
      authorCiphertextHash: toHex(sealed.authorCiphertextHash),
      authorStatementHash: toHex(await sha256(sealed.authorStatement)),
    },
  };
}

type AuthorRow = Awaited<ReturnType<typeof authorRow>>;

/**
 * An open request as the export page sends it, with the author's row first: Zélia Autora's, unless `author` is
 * given, and `request`'s values over the defaults.
 */
export async function openRequest(
  keys: { publicKey: Uint8Array; privateKey: Uint8Array },
  versionHash: Uint8Array,
  request: Partial<OpenRequest> & Pick<OpenRequest, "fields">,
  author?: AuthorRow,
): Promise<OpenRequest> {
  const row =
    author ??
    (await authorRow(
      keys.publicKey,
      versionHash,
      { fullName: "Zélia Autora" },
      { receivedDay: "2026-10-25", exportNo: 1 },
    ));
  return {
    type: "open",
    privateKey: keys.privateKey.slice(),
    versionHash,
    authorEvidence: row.authorEvidence,
    petitionId: crypto.randomUUID(),
    guestSignatures: false,
    notices: [],
    locale: "pt-PT",
    messages: {},
    exportNo: 1,
    ...request,
    submissions: [structuredClone(row.submission), ...(request.submissions ?? [])],
  };
}

/** Lays the open list out and draws its whole file, page after page, as the delivery page does for a download. */
export async function drawnList(request: LayoutRequest, canvas: CanvasFactory): Promise<LayoutResult & { pdf: Blob }> {
  const laidOut = await layoutPages(request, canvas);
  const pages: Blob[] = [];
  for (let page = 0; page < laidOut.pageCount; page++) pages.push(await drawFilePage(page));
  return { ...laidOut, pdf: new Blob(pages, { type: "application/pdf" }) };
}
