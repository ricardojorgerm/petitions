// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Device-local storage in IndexedDB: one object store, one connection per page (reopened when the browser closes it),
 * and a non-extractable AES-GCM holding key that never leaves this browser profile. Only the tables use it.
 */
import { additionalData, aeadDecrypt, aeadEncrypt, canonicalBytes, fromUtf8, LABELS } from "@petitions/crypto";

const DATABASE = "petitions";
const STORE = "device";
/** The holding key's own record: the store's, not a table's. */
export const HOLDING_KEY = "holding-key";

let connection: Promise<IDBDatabase> | undefined;

/** The page's connection, opened on first use and again after the browser closed it. */
function database(): Promise<IDBDatabase> {
  if (connection) return connection;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const opened = request.result;
      // Another tab upgrading the database, or the browser closing it (its data cleared, say): the next
      // operation opens a new connection.
      opened.onversionchange = () => {
        opened.close();
        forget(opening);
      };
      opened.onclose = () => forget(opening);
      resolve(opened);
    };
    request.onerror = () => {
      forget(opening);
      reject(request.error);
    };
    // Another tab holds an older version open (a later upgrade): this attempt fails, the next one tries again.
    request.onblocked = () => {
      forget(opening);
      reject(new Error("device storage is held open by another tab"));
    };
  });
  connection = opening;
  return opening;
}
const forget = (closed: Promise<IDBDatabase>) => {
  if (connection === closed) connection = undefined;
};

/** A transaction on the page's connection; one closed without notice is replaced once. */
async function transaction(mode: IDBTransactionMode): Promise<IDBTransaction> {
  const current = database();
  try {
    return (await current).transaction(STORE, mode);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
    forget(current);
    return (await database()).transaction(STORE, mode);
  }
}

/**
 * One transaction. `setup` starts the work and says what to answer once the transaction completes; when it
 * aborts, or the setup throws (a value that cannot be stored), the error is passed on with nothing written.
 */
async function inTransaction<T>(
  mode: IDBTransactionMode,
  setup: (store: IDBObjectStore, transaction: IDBTransaction) => { result: () => T; failure?: () => unknown },
): Promise<T> {
  const started = await transaction(mode);
  return new Promise<T>((resolve, reject) => {
    try {
      const work = setup(started.objectStore(STORE), started);
      started.oncomplete = () => resolve(work.result());
      started.onabort = () => reject(work.failure?.() ?? started.error ?? new Error("device transaction aborted"));
    } catch (error) {
      try {
        started.abort();
      } catch {
        // Already finished: nothing of it to undo.
      }
      reject(error);
    }
  });
}

export function getRecord(key: string): Promise<unknown> {
  return inTransaction("readonly", (store) => {
    const request = store.get(key);
    return { result: () => request.result as unknown };
  });
}

/** Every record whose key starts with `prefix`, in key order, from one reading. */
export function getRecords(prefix: string): Promise<{ key: string; value: unknown }[]> {
  return inTransaction("readonly", (store) => {
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const keys = store.getAllKeys(range);
    const values = store.getAll(range);
    return {
      result: () => keys.result.map((key, index) => ({ key: String(key), value: values.result[index] as unknown })),
    };
  });
}

export function putRecord(key: string, value: unknown): Promise<void> {
  return inTransaction("readwrite", (store) => {
    store.put(value, key);
    return { result: () => undefined };
  });
}

/** Deletes every one of `keys` in one transaction: all of them go, or none. */
export function deleteRecords(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return Promise.resolve();
  return inTransaction("readwrite", (store) => {
    for (const key of keys) store.delete(key);
    return { result: () => undefined };
  });
}

/** The holding key as last read, with the connection it was read on: a new connection reads it again. */
let heldKey: { on: Promise<IDBDatabase>; key: CryptoKey } | undefined;

/** The holding key, made by the first writer: the read and the choice share a write transaction, across tabs. */
async function holdingKey(): Promise<CryptoKey> {
  // Kept while the connection it was read on is open: cleared site data closes it, and a new key is made then.
  const on = database();
  if (heldKey?.on === on && connection === on) return heldKey.key;
  const key = await readOrMakeHoldingKey();
  if (connection === on) heldKey = { on, key };
  return key;
}

async function readOrMakeHoldingKey(): Promise<CryptoKey> {
  const existing = await getRecord(HOLDING_KEY);
  if (existing instanceof CryptoKey) return existing;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // A competing first writer must use the stored key rather than replace the key protecting the other
  // writer's ciphertext.
  return inTransaction("readwrite", (store, started) => {
    let selected = key;
    let failure: unknown;
    const request = store.get(HOLDING_KEY);
    request.onsuccess = () => {
      try {
        if (request.result instanceof CryptoKey) selected = request.result;
        else store.put(key, HOLDING_KEY);
      } catch (error) {
        failure = error;
        started.abort();
      }
    };
    return { result: () => selected, failure: () => failure };
  });
}

/** `value` sealed under the holding key, bound to the record's key. */
export async function seal(key: string, value: unknown): Promise<Uint8Array> {
  return aeadEncrypt(await holdingKey(), canonicalBytes(value), additionalData(LABELS.holding, key));
}

/** What `seal` sealed under `key`, or undefined when it does not open. */
export async function unseal(key: string, stored: unknown): Promise<unknown> {
  if (!(stored instanceof Uint8Array)) return undefined;
  try {
    return JSON.parse(fromUtf8(await aeadDecrypt(await holdingKey(), stored, additionalData(LABELS.holding, key))));
  } catch {
    return undefined;
  }
}
