// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Email issuance (docs/protocol.md#4-anonymous-endpoints-and-failure-handling): the delayed, generic emails that carry
 * blind signatures for signing and withdrawing, for members and for guests, and the admission places and quotas they
 * spend. Issuance is not petition-aware: the server never sees `token`.
 */
export { emailQuotaBucket, normalizeEmail } from "./tickets/mailbox.ts";
export { upgradeAdmission } from "./tickets/admission.ts";
export type { AdmissionUpgradeError, AdmissionUpgradeRequest } from "./tickets/admission.ts";
export { issueGuestEmail, issueGuestWithdrawalEmail, issueWithdrawalEmail, issueWithEmail } from "./tickets/issue.ts";
export type { EmailRouteRequest, GuestEmailRequest, IssuanceError } from "./tickets/issue.ts";
