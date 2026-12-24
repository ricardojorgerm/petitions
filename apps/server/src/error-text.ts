// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** How an error is told in a log or on a console: what kind it was, never a value the logs keep out. */

/** An error's class name, for a line that says what kind of failure it was without its details; of several, each once. */
export function errorName(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length)
    return [...new Set(error.errors.map(errorName))].join(", ");
  return error instanceof Error ? error.constructor.name : "error";
}

/** A message with the credentials of any connection URL in it hidden. */
export const withoutCredentials = (message: string) => message.replace(/\/\/[^/\s@]*@/g, "//***@");

/** An error's class name and message, with the credentials of any connection URL in it hidden. */
export function errorDetails(error: unknown): string {
  return `${errorName(error)}: ${withoutCredentials(error instanceof Error ? error.message : "unknown error")}`;
}
