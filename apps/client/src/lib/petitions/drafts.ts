// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Account-key encrypted draft checkpoints. Each opened draft keeps its own recovery copy (one per store, so a copy
 * chosen in the picker never overwrites the one this tab was editing); server writes compare revisions.
 */
import { decryptBlob, encryptBlob, fromBase64Url, toBase64Url, sha256, toHex, LABELS } from "@petitions/crypto";
import { ApiError, del, get, put } from "../site/api.ts";
import { deviceTable, isArray, isNumber, isString, nullable, shaped } from "../site/device-tables.ts";
import type { UnlockedAccount } from "../account/index.ts";
import { quietRemaining, hasSignaturePrivacyWindowElapsed } from "../site/identified.ts";

export interface Checkpoint {
  blob: string;
  revision: number | null;
  updatedAt: number;
  /** The SHA-256 (hex) of each ciphertext this copy's line of writes produced: the last 32, and any unanswered. */
  knownCiphertextHashes: string[];
}

/** A copy of a draft and where its line of writes stands: the account revision it last saw, and its writes. */
export interface DraftLineage {
  revision: number | null;
  knownCiphertextHashes: string[];
}

/**
 * Every copy of every draft on this browser, by `<accountId>:<petitionId>:<writer>`: one per store that wrote
 * it, so tabs never write over each other's copy.
 */
export const draftCopies = /* @__PURE__ */ deviceTable<Checkpoint>({
  prefix: "draft:",
  sealed: false,
  decode: (stored) =>
    shaped<Checkpoint>(stored, {
      blob: isString,
      revision: nullable(isNumber),
      updatedAt: isNumber,
      knownCiphertextHashes: isArray,
    }),
  scope: "account",
});

export type SaveState = "local" | "synced";

export interface SaveOptions {
  /**
   * "immediate" uploads as soon as the checkpoint is written (the author asked). "background" spaces uploads
   * 5 s apart and, right after a signature, holds the upload on the device until the window has passed.
   */
  sync: "immediate" | "background";
  /**
   * A failure found after the returned promise has settled, by an upload held back for that window: it is
   * the same failure a save would have met (a conflict, say), and the checkpoint stays saved on the device.
   */
  onLateFailure?: (error: unknown) => void;
}

export class DraftStore<T extends { petitionId: string }> {
  private revision: number | null;
  private knownCiphertextHashes: string[];
  /** Copies sent since the account last answered an upload: it may hold any of them without this tab knowing. */
  private readonly unanswered = new Set<string>();
  /** Local checkpoints, one at a time. */
  private localWriteQueue: Promise<unknown> = Promise.resolve();
  /** Uploads to the account, one at a time, after their local checkpoint. */
  private uploadQueue: Promise<unknown> = Promise.resolve();
  /** The latest local checkpoint, with its failure kept for the caller. */
  private latestLocalWrite: Promise<void> = Promise.resolve();
  private lastSyncAt = 0;
  /** The upload held back by the window after a signature, sent when the window has passed. */
  private quietRetry: ReturnType<typeof setTimeout> | undefined;
  /** The ids of the account's copies start with it. */
  private readonly within: string;
  private readonly writer: string;
  private readonly account: UnlockedAccount;
  /** Hours a background upload waits after this device's last signature. */
  private readonly quietHours: number;
  /** `lineage`: where the opened copy's line of writes stands; a new draft has none. */
  constructor(account: UnlockedAccount, options: { quietHours?: number; lineage?: DraftLineage } = {}) {
    this.account = account;
    this.quietHours = options.quietHours ?? 0;
    this.revision = options.lineage?.revision ?? null;
    this.knownCiphertextHashes = [...(options.lineage?.knownCiphertextHashes ?? [])];
    this.within = `${account.accountId}:`;
    this.writer = crypto.randomUUID();
  }
  private key(id: string) {
    return `${this.within}${id}:${this.writer}`;
  }
  /** A draft opens only under its own petition id: the site cannot serve one draft as another. */
  private async decode(blob: string, petitionId: string): Promise<T> {
    return decryptBlob<T>(this.account.amk, LABELS.draft, this.account.accountId, fromBase64Url(blob), petitionId);
  }
  /** This browser's copies, newest first, and how many could not be read: one unreadable copy hides no other. */
  async listLocalCopies(): Promise<{
    copies: ({ key: string; draft: T; updatedAt: number } & DraftLineage)[];
    unreadable: number;
  }> {
    const copies = [];
    let unreadable = 0;
    for (const { id, value: cp } of await draftCopies.listAll(this.within)) {
      try {
        if (!cp) throw new Error("not a checkpoint");
        copies.push({
          key: id,
          draft: await this.decode(cp.blob, id.slice(this.within.length, id.lastIndexOf(":"))),
          revision: cp.revision,
          updatedAt: cp.updatedAt,
          knownCiphertextHashes: cp.knownCiphertextHashes,
        });
      } catch {
        unreadable++;
      }
    }
    return { copies: copies.sort((a, b) => b.updatedAt - a.updatedAt), unreadable };
  }
  /** The account's copy of draft `id`, if any, with its lineage; this store's own lineage is left as it is. */
  async remote(id: string): Promise<{ draft: T | undefined } & DraftLineage> {
    const result = await get<{ data: string | null; revision: number | null }>(`/api/account/blobs/draft/${id}`);
    return {
      draft: result.data ? await this.decode(result.data, id) : undefined,
      revision: result.revision,
      knownCiphertextHashes: result.data ? [await this.fingerprint(result.data)] : [],
    };
  }
  private async fingerprint(blob: string): Promise<string> {
    return toHex(await sha256(fromBase64Url(blob)));
  }
  localReady(): Promise<void> {
    return this.latestLocalWrite;
  }
  save(draft: T, onSaveState: (state: SaveState) => void, options: SaveOptions = { sync: "immediate" }): Promise<void> {
    const snapshot = structuredClone(draft);
    // A newer save takes over any held-back upload: it is sent or held back in its turn.
    clearTimeout(this.quietRetry);
    let blob: string;
    let hash: string;
    const local = this.localWriteQueue.then(async () => {
      blob = toBase64Url(
        await encryptBlob(this.account.amk, LABELS.draft, this.account.accountId, snapshot, 4096, snapshot.petitionId),
      );
      hash = await this.fingerprint(blob);
      this.knownCiphertextHashes = [...this.knownCiphertextHashes, hash].filter(
        (known, index, all) => index >= all.length - 32 || this.unanswered.has(known),
      );
      const checkpoint: Checkpoint = {
        knownCiphertextHashes: this.knownCiphertextHashes,
        blob,
        revision: this.revision,
        updatedAt: Date.now(),
      };
      // Under the copy's lock, like the revision an upload writes into it: one never undoes the other.
      await draftCopies.update(this.key(snapshot.petitionId), () => checkpoint);
      onSaveState("local");
    });
    this.latestLocalWrite = local;
    this.localWriteQueue = local.catch(() => undefined);
    return local.then(() => {
      const sync = this.uploadQueue.then(async () => {
        const isLatest = async () => (await draftCopies.get(this.key(snapshot.petitionId)))?.blob === blob;
        if (!(await isLatest())) return;
        if (options.sync === "background") {
          const wait = Math.max(0, 5000 - (Date.now() - this.lastSyncAt));
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          if (!(await isLatest())) return;
          // A background upload is an identified request: held back after a signature (`uploadWhenQuiet`).
          if (!(await hasSignaturePrivacyWindowElapsed(this.quietHours))) {
            await this.uploadWhenQuiet(snapshot.petitionId, blob, hash, onSaveState, options.onLateFailure);
            return;
          }
        }
        await this.upload(snapshot.petitionId, blob, hash, onSaveState);
      });
      this.uploadQueue = sync.catch(() => undefined);
      return sync;
    });
  }
  private async upload(id: string, blob: string, hash: string, onSaveState: (state: SaveState) => void): Promise<void> {
    this.unanswered.add(hash);
    let revision: number | undefined;
    for (let retry = 0; retry < 8; retry++) {
      try {
        revision = (
          await put<{ revision: number }>(
            `/api/account/blobs/draft/${id}`,
            { data: blob, revision: this.revision },
            15_000,
          )
        ).revision;
        break;
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "blob-conflict")) throw error;
        const remote = await get<{ data: string | null; revision: number | null }>(`/api/account/blobs/draft/${id}`);
        // Reconcile only an encrypted write from this selected copy's lineage.
        // A different tab's new ciphertext remains a real conflict.
        if (!remote.data || !this.knownCiphertextHashes.includes(await this.fingerprint(remote.data))) throw error;
        this.revision = remote.revision;
      }
    }
    if (revision === undefined) throw new ApiError("blob-conflict", "", 409);
    this.unanswered.clear();
    this.revision = revision;
    this.lastSyncAt = Date.now();
    await draftCopies.update(this.key(id), (current) => (current ? { ...current, revision } : undefined));
    onSaveState("synced");
  }
  /**
   * Holds the upload until the window after the last signature has passed, then sends it if it
   * is still this tab's latest copy. A signature in the meantime (any tab) holds it again. What the upload
   * then fails with goes to `onLateFailure`, since the save that arranged it has long returned.
   */
  private async uploadWhenQuiet(
    id: string,
    blob: string,
    hash: string,
    onSaveState: (state: SaveState) => void,
    onLateFailure?: (error: unknown) => void,
  ) {
    const wait = await quietRemaining(this.quietHours);
    clearTimeout(this.quietRetry);
    this.quietRetry = setTimeout(() => {
      const sync = this.uploadQueue.then(async () => {
        if ((await draftCopies.get(this.key(id)))?.blob !== blob) return;
        if (!(await hasSignaturePrivacyWindowElapsed(this.quietHours)))
          return this.uploadWhenQuiet(id, blob, hash, onSaveState, onLateFailure);
        await this.upload(id, blob, hash, onSaveState);
      });
      this.uploadQueue = sync.catch((error: unknown) => onLateFailure?.(error));
    }, wait + 1_000);
  }
  async remove(id: string): Promise<void> {
    // Other tabs may hold unsynced/conflicting work for this ID. Keep their copies.
    await draftCopies.delete(this.key(id));
  }
  /** The author deletes a draft: its account copy, then every tab's copy in this browser. */
  async discard(id: string): Promise<void> {
    // Let this tab's queued writes land first, so none of them recreates the draft afterwards.
    await this.localWriteQueue;
    await this.uploadQueue;
    await del(`/api/account/blobs/draft/${id}`);
    const copies = await draftCopies.listAll(`${this.within}${id}:`);
    await draftCopies.deleteMany(copies.map((copy) => copy.id));
  }
}
