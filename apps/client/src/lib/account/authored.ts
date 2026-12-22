// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Petitions this device knows the account wrote: a plain local hint, since authorship is public. Only these pages load
 * the author tools, so viewing anyone else's petition never becomes an identified moment.
 */
const AUTHORED = "petitions-authored";
const read = (): string[] => {
  try {
    const value = JSON.parse(localStorage.getItem(AUTHORED) ?? "[]") as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
};
const write = (ids: readonly string[]) => {
  try {
    localStorage.setItem(AUTHORED, JSON.stringify(ids));
  } catch {
    /* A full or disabled store only hides the author tools on this device. */
  }
};
export const rememberAuthored = (ids: readonly string[]) => write([...ids]);
export const addAuthored = (id: string) => {
  const ids = read();
  if (!ids.includes(id)) write([...ids, id]);
};
export const isAuthored = (id: string) => read().includes(id);
export const forgetAuthored = () => {
  try {
    localStorage.removeItem(AUTHORED);
  } catch {
    /* nothing stored */
  }
};
