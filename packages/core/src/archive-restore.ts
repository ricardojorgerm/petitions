// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Restore archive facts through the same storage operations as live services. */
import { advanceModeration, derivePetition, deriveRetrieval } from "./archive-derive.ts";
import type { ArchiveKind } from "./archive-format.ts";
import type { ArchiveRecords } from "./archive-records.ts";
import type { ArchiveStore, StorageOperations } from "./ports.ts";
import type { SiteLimits } from "./rows.ts";
import { NO_MODERATION, type ModerationState } from "./visibility.ts";

type RestoreWriters = {
  [K in ArchiveKind]: (records: AsyncIterable<ArchiveRecords[K]>) => Promise<number>;
};

function recordsOneAtATime<T>(write: (record: T) => Promise<void>) {
  return async (records: AsyncIterable<T>): Promise<number> => {
    let written = 0;
    for await (const record of records) {
      await write(record);
      written++;
    }
    return written;
  };
}

function recordsInBatches<T>(write: (records: T[]) => Promise<void>) {
  return async (records: AsyncIterable<T>): Promise<number> => {
    let count = 0;
    let batch: T[] = [];
    for await (const record of records) {
      count++;
      batch.push(record);
      if (batch.length === 500) {
        await write(batch);
        batch = [];
      }
    }
    if (batch.length) await write(batch);
    return count;
  };
}

// Log hashes and group roots are checked before the restore and again in its transaction, not recomputed here.
function restoreWriters(storage: StorageOperations, archive: ArchiveStore): RestoreWriters {
  return {
    retiredLog: recordsOneAtATime((record) => archive.restoreRetiredLogEntry(record)),
    log: recordsOneAtATime((record) => storage.insertTransparencyEntry(record)),
    queuedLog: recordsOneAtATime((record) => storage.queueTransparency(record)),
    account: recordsOneAtATime((record) => storage.insertAccount(record)),
    credential: recordsOneAtATime(({ counterAssertion, ...record }) =>
      storage.insertCredential({ ...record, ...(counterAssertion && { counterAssertion }) }),
    ),
    keyring: recordsOneAtATime(async (record) => {
      const result = await storage.createKeyring(record);
      if (!result.ok) throw new Error(`keyring for ${record.accountId} was refused: ${result.reason}`);
    }),
    profile: recordsOneAtATime(({ contact, ...record }) =>
      storage.putProfile({ ...record, ...(contact !== undefined && { contact }) }),
    ),
    blob: recordsOneAtATime((record) => archive.restoreBlob(record)),
    administrator: recordsOneAtATime((record) => storage.putAdministrator(record)),
    deletedAccount: recordsOneAtATime((record) => storage.insertDeletedAccount(record.accountMac)),
    group: recordsOneAtATime((record) => archive.restoreGroup(record)),
    groupChange: async (records) => {
      let count = 0;
      const logged = new Map<string, number>();
      for await (const { added, ...root } of records) {
        await insertCommitments(storage, root.groupId, added);
        if (!(await storage.assignPendingToBatch(root.groupId, root.batchNo)))
          throw new Error(`group ${root.groupId} batch ${root.batchNo} was refused`);
        await storage.insertGroupRoot(root);
        if (root.logged) logged.set(root.groupId, root.batchNo);
        count++;
      }
      for (const [groupId, batchNo] of logged) await storage.markGroupRootsLogged(groupId, batchNo);
      return count;
    },
    pendingCommitment: recordsInBatches(async (records) => {
      const groups = new Map<string, string[]>();
      for (const { groupId, commitment } of records) {
        const commitments = groups.get(groupId);
        if (commitments) commitments.push(commitment);
        else groups.set(groupId, [commitment]);
      }
      for (const [groupId, commitments] of groups) await insertCommitments(storage, groupId, commitments);
    }),
    ticketEpoch: recordsOneAtATime((record) => storage.insertTicketKey(record)),
    spentTicket: recordsInBatches(async (records) => {
      if ((await storage.insertSpentTickets(records)) !== records.length)
        throw new Error("a spent ticket is already recorded");
    }),
    spentAdmission: recordsOneAtATime(async (record) => {
      if (!(await storage.spendAdmission(record.tokenHash, record.epochId)))
        throw new Error(`an admission is already spent for epoch ${record.epochId}`);
    }),
    spentAllowance: recordsOneAtATime(async (record) => {
      if ((await storage.spendAllowance(record.epochId, record.tagHash, record.batchHash)) !== "new")
        throw new Error(`an allowance is already spent for epoch ${record.epochId}`);
    }),
    petition: recordsOneAtATime(async (record) => {
      const { petition, version } = await derivePetition(record);
      await storage.insertPetition(petition);
      await storage.insertPetitionVersion(version);
    }),
    petitionChange: recordsOneAtATime((record) => storage.insertPetitionChange(record)),
    removal: recordsOneAtATime((record) => storage.insertRemoval(record.petitionId, record.removalId, record.day)),
    moderationAction: async (records) => {
      let count = 0;
      const moderation = new Map<string, ModerationState>();
      for await (const record of records) {
        moderation.set(
          record.petitionId,
          advanceModeration(moderation.get(record.petitionId) ?? NO_MODERATION, record),
        );
        await storage.insertModerationAction(record);
        count++;
      }
      for (const [id, state] of moderation) await storage.updateModeration(id, state);
      return count;
    },
    limitChange: recordsOneAtATime((record) =>
      storage.insertLimitChange({ ...record, values: limitValues(record.values) }),
    ),
    limits: recordsOneAtATime((record) => storage.setSiteLimits({ ...record, values: limitValues(record.values) })),
    report: recordsOneAtATime((record) => archive.restoreReport(record)),
    submission: recordsInBatches((records) =>
      storage.insertSubmissions(
        records.map((record) => ({
          ...record,
          ciphertext: record.ciphertext ?? new Uint8Array(),
          sealedStatement: record.sealedStatement ?? new Uint8Array(),
        })),
      ),
    ),
    withdrawalNotice: recordsOneAtATime((record) =>
      storage.insertWithdrawalNotice({ ...record, sealedStatement: record.sealedStatement ?? new Uint8Array() }),
    ),
    retrieval: recordsOneAtATime((record) => storage.insertRetrieval(deriveRetrieval(record))),
    signatureLog: recordsInBatches((records) => storage.insertSubmissionsLogEntries(records)),
    queuedSignatureLog: recordsInBatches((records) => storage.queueSubmissionsLogs(records)),
  };
}

function limitValues(values: ArchiveRecords["limits"]["values"]): SiteLimits["values"] {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

async function insertCommitments(storage: StorageOperations, groupId: string, commitments: string[]): Promise<void> {
  if ((await storage.insertCommitments(groupId, commitments)) !== commitments.length)
    throw new Error(`a commitment is already recorded in group ${groupId}`);
}

/** Restore one verified kind inside the caller's import transaction. */
export function restoreRecords<K extends ArchiveKind>(
  storage: StorageOperations,
  archive: ArchiveStore,
  kind: K,
  records: AsyncIterable<ArchiveRecords[K]>,
): Promise<number> {
  return restoreWriters(storage, archive)[kind](records);
}

/** Restore the database's nulls using the ordinary purge after all payload records have been inserted. */
export async function purgeRestoredPetitions(
  storage: StorageOperations,
  records: AsyncIterable<ArchiveRecords["petition"]>,
): Promise<void> {
  const ids: string[] = [];
  for await (const record of records) {
    if (record.state === "purged" || record.removedOn !== null) ids.push(record.id);
  }
  for (const id of ids) await storage.purgePetitionData(id);
}
