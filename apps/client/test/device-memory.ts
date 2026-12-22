// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The device store in memory, for tests that mock it: records kept in `records` by key, copied in and out as IndexedDB
 * copies them, with sealing left out so a test reads and sets what a table holds directly.
 */
const copy = <T>(value: T): T => {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
};

export function memoryDeviceStore(records: Map<string, unknown>) {
  return {
    HOLDING_KEY: "holding-key",
    getRecord: async (key: string) => copy(records.get(key)),
    getRecords: async (prefix: string) =>
      [...records].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: copy(value) })),
    putRecord: async (key: string, value: unknown) => void records.set(key, copy(value)),
    deleteRecords: async (keys: readonly string[]) => {
      for (const key of keys) records.delete(key);
    },
    seal: async (_key: string, value: unknown) => value,
    unseal: async (_key: string, stored: unknown) => stored,
  };
}

/** Minimal in-memory Web Storage (`localStorage` / `sessionStorage`) stand-in for unit tests. */
export function memoryWebStorage(values = new Map<string, string>()): Storage {
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, String(value)),
  };
}
