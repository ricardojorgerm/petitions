// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The JSON payloads embedded by server pages and read by browser page scripts. */
import type { AddressPart, AreaLevel, FieldDefinition } from "@petitions/core/field-model";
import type { SiteBrand, SocialCardInput } from "./social-card.ts";

/** A file of the build and the SRI hash of its bytes, as the build's manifest lists it. */
export interface Asset {
  file: string;
  integrity: string;
}

export interface BasePageData {
  publicSlotMinutes: number;
  origin: string;
  offline?: string | undefined;
  rpId: string;
  locale: string;
  messages: Record<string, string>;
  treeDepth: number;
  anonymityFloor: number;
  artifacts: { wasm: string; zkey: string };
  /** The Web Workers, started only from bytes that match their hash (workers/checked-worker.ts). */
  prover: Asset | null;
  renderer: Asset | null;
  signer: Asset | null;
  layeredKeys: Asset | null;
  /** The worker that saves a file as a page makes it (lib/delivery/saving.ts). */
  downloadWorker: string | null;
  submitDelaySeconds: { min: number; max: number };
  identifiedWindowHours: number;
  /** Device slots per account, and tickets per slot per epoch. */
  ticketSlots: number;
  /** How long a signature may wait on the device (email link, or the anonymity floor). */
  pendingSignatureHours: number;
  ticketsPerDevice: number;
  /** The levels of each area catalog the region's fields use, as its pack describes them. */
  areaCatalogs?: Record<string, { levels: readonly AreaLevel[]; targetKey: string }>;
  /** The boxes of the region's address block, as its pack describes them. */
  addressParts?: readonly AddressPart[] | undefined;
  /** On pages that share a petition: the flyer's worker and the page's own card. */
  sharePdf?: Asset | undefined;
  card?: SocialCardInput;
  /** The operator's logo and name font, where the config names them. */
  brand?: SiteBrand;
}

export interface AccountData extends BasePageData {
  catalog: readonly FieldDefinition[];
}

export interface CreateData extends BasePageData {
  catalog: readonly FieldDefinition[];
  recipients: readonly { id: string; name: string }[];
  undertaking: { version: string; text: string };
  region: { id: string; version: string };
  suggestedMilestones: readonly number[];
  maxOpenDays: number;
  today: string;
  /** The site takes signatures without an account, so the author may choose them. */
  guestSignatures: boolean;
  undertakings?: Record<string, string>;
}

export interface DeliveryData extends BasePageData {
  petitionId: string;
  slug: string;
  today: string;
}

export interface SignPageData extends BasePageData {
  petitionId: string;
  slug: string;
  title: string;
  /** The language the petition's text is shown in. */
  textLocale: string;
  fields: FieldDefinition[];
  eligibleGroup: string;
  /** The petition takes signatures without an account, and the site has them switched on. */
  guest: boolean;
  /** The last day withdrawals may be accepted: how long a guest's receipt is kept. */
  withdrawalsUntil: string;
}

export interface ReportData extends BasePageData {
  reportsPerDay: number;
}

export interface WithdrawPageData extends BasePageData {
  petitionId: string;
  slug: string;
  eligibleGroup: string;
  /** The petition took signatures without an account. */
  guest?: boolean;
}
