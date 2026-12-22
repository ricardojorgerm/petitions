// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Structural safety for opened signer records. The site cannot see inside a sealed record, so one valid ticket and
 * proof can carry anything: these limits protect the author's browser, cannot be overridden, and a row that breaks
 * them is set aside with a reason. A region validator's failure never sets a row aside. A record is read only at the `_version` this release seals, and only its known keys.
 */
import {
  appField,
  appFieldKinds,
  checkRecordFieldShapes,
  fieldKinds,
  GUEST_WITHDRAWAL_TAG_ID,
  RECORD_SIGNER_ID,
  SEALED_VERSION,
  SEALED_VERSION_ID,
  type FieldDefinition,
} from "@petitions/core/field-model";
import type { SignerRecord } from "@petitions/core";
import { pick } from "../protocol/decode.ts";

/** The largest decoded record accepted (the site's default ciphertext limit). */
export const MAX_RECORD_BYTES = 16_384;

export type SetAsideReason = "unreadable" | "wrong-version" | "other-version" | "malformed" | "too-large";

export type OpenedRecordShapeResult =
  { ok: true; fields: Record<string, unknown> } | { ok: false; reason: SetAsideReason };

type CheckedField = FieldDefinition | ReturnType<typeof appField>;

/** The petition's kinds, each value within the form's character limits; the app's fields have their own. */
const kinds = { ...fieldKinds(), ...appFieldKinds } as Record<
  string,
  { shape(value: unknown, field: CheckedField): "ok" | "malformed" | "too-large" }
>;
const shapeCheck = (type: string) => (Object.hasOwn(kinds, type) ? kinds[type] : undefined);

/**
 * Checks an opened record's fields of this release's `_version` against this version's field snapshot and the app's
 * fields (the guest tag only on a petition that takes guests, so anywhere else it is malformed): the shape check of
 * @petitions/sealed-forms, with the petition's kinds.
 */
export function checkOpenedRecordShape(
  fields: readonly FieldDefinition[],
  values: SignerRecord["fields"],
  guestSignatures = false,
): OpenedRecordShapeResult {
  if (values[SEALED_VERSION_ID] !== SEALED_VERSION) return { ok: false, reason: "other-version" };
  const app = [appField(RECORD_SIGNER_ID), appField(GUEST_WITHDRAWAL_TAG_ID), appField(SEALED_VERSION_ID)];
  const checked = [...fields, ...app];
  const ids = checked.map((field) => field.id);
  return checkRecordFieldShapes<CheckedField>(checked, pick(values, ids), (type) =>
    type === GUEST_WITHDRAWAL_TAG_ID && !guestSignatures ? undefined : shapeCheck(type),
  );
}
