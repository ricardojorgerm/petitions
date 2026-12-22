// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Every table of device storage, named in one place: a page that sweeps device storage or forgets an account loads them
 * all through `useAllDeviceTables`, so the sweep and `forgetOnDevice` reach every kind of record, whichever the page
 * itself uses. A table declared anywhere and missing here fails the client's tests.
 */
import { useTables } from "../lib/site/device-tables.ts";
import { lastIdentified, lastSignature } from "../lib/site/identified.ts";
import { logIndex } from "../lib/site/transparency.ts";
import { accountViews, deviceCopies, localMasterKeys, sessionKeys } from "../lib/account/device.ts";
import { deviceIds } from "../lib/account/slots.ts";
import { pendingSavedDetails } from "../lib/account/vault.ts";
import { wallets, walletTickets } from "../lib/membership/allowance.ts";
import { authenticatedRoots, groupCaches, privateViews, rememberedRoots } from "../lib/membership/groups.ts";
import { reportSlots } from "../lib/moderation/report.ts";
import { draftCopies } from "../lib/petitions/drafts.ts";
import { pendingSignatures } from "../lib/signing/confirmation.ts";
import { guestReceipts } from "../lib/signing/guest-receipts.ts";
import { activeWithdrawal, pendingWithdrawals } from "../lib/signing/guest-withdraw.ts";
import { retryBodies } from "../lib/signing/state.ts";
import { attemptHistories, deviceEnvelopes, lastBackups, vaultCopies } from "../lib/signing/state/receipts.ts";

export function useAllDeviceTables(): void {
  useTables(
    lastIdentified,
    lastSignature,
    logIndex,
    accountViews,
    deviceCopies,
    localMasterKeys,
    sessionKeys,
    deviceIds,
    pendingSavedDetails,
    wallets,
    walletTickets,
    authenticatedRoots,
    groupCaches,
    privateViews,
    rememberedRoots,
    reportSlots,
    draftCopies,
    pendingSignatures,
    guestReceipts,
    activeWithdrawal,
    pendingWithdrawals,
    retryBodies,
    attemptHistories,
    deviceEnvelopes,
    lastBackups,
    vaultCopies,
  );
}
