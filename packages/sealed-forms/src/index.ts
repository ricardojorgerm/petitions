// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The sealed form, apart from petitions: a form is field definitions and a public key, and an answer is sealed in the
 * respondent's browser to that key, so only the form's creator reads it. Every function takes and returns bytes or
 * plain objects: no network, storage or DOM. Labels are arguments, so the package has no protocol prefix of its own.
 * This root entry is what every form needs; each optional part is its own entry in `package.json`.
 */
export * from "./document.ts";
export * from "./sealing.ts";
export * from "./record.ts";
export { isPublicKey } from "./primitives/hpke.ts";
export { RecordError, type RecordEnvelope, type RecordErrorCode } from "./record-format.ts";
export * from "./fields.ts";
