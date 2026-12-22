// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The editor's page data, form helpers, and its state: who is signed in and the draft being edited. */
import type { AddressSelection, AreaSelection, PetitionDocument, Goals } from "@petitions/core";
import { errorMessage } from "../../lib/site/api.ts";
import { byId, status } from "../../lib/site/dom.ts";
import { readPageData } from "../../lib/site/page.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import { DraftStore } from "../../lib/petitions/drafts.ts";
import type { AuthorIdentity } from "@petitions/rendering";

import type { CreateData } from "@petitions/rendering";
export type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
export type PetitionText = {
  thankYou?: string;
  title: string;
  summary: string;
  sections: { id: string; title: string; body: string }[];
};
export interface PendingPublication {
  document: PetitionDocument;
  authorCiphertext: string;
  authorStatement: string;
  slug: string;
  closesOn: string;
  goals: Goals;
  privateKeyWraps: { wrapId: string; wrapped: string }[];
  /** Set just before the request goes out: from then on the site may have received it. */
  sent?: boolean;
}
export interface Draft extends PetitionText {
  petitionId: string;
  privateKey: string;
  publicKey: string;
  recipient: string;
  closesOn: string;
  locale: string;
  milestones: string;
  adhesionDays: number;
  reopenAllowed?: boolean;
  /** Accept signatures confirmed by email without an account; absent when the site takes none. */
  guestSignatures?: boolean;
  fieldIds: string[];
  requiredIds: string[];
  area?: AreaSelection | undefined;
  address?: AddressSelection | undefined;
  customFields: { id: string; label: string; required: boolean }[];
  slug: string;
  translations?: Record<string, PetitionText>;
  authorRecord?: Record<string, unknown>;
  pending?: PendingPublication;
  editorStep?: number;
}

export const { data, t } = readPageData<CreateData>();
export const areaConfig = document.getElementById("area-config") as
  (HTMLElement & { value: AreaSelection | undefined; invalid: boolean }) | null;

export const addressConfig = document.getElementById("address-config") as
  (HTMLElement & { value: AddressSelection | undefined; problem: string | undefined }) | null;

export interface Profile {
  handle: string;
  displayName: string;
  bio: string;
  contact?: string;
}

/** Who is signed in, and the account's public author profile. */
export const session: {
  unlocked: UnlockedAccount | undefined;
  /** The account's one public profile: every new petition uses it; it is created here when missing. */
  profile: Profile | null;
  identity: AuthorIdentity | null;
  profileLoaded: boolean;
} = { unlocked: undefined, profile: null, identity: null, profileLoaded: false };

/** The draft being edited, the editor step, and where saving it stands. */
export const editor: {
  draft: Draft | undefined;
  /** Where the draft is saved, in this browser and in the account; replaced when another draft is chosen. */
  store: DraftStore<Draft> | undefined;
  step: number;
  /** The pending save into this browser's copy. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** This browser's copy holds every edit. */
  localSaved: boolean;
  /** applyDraftToEditor() is filling the form: onDraftFormChanged() ignores what that does. */
  applying: boolean;
  /** The draft as it was before the last removal, offered back until the next edit. */
  undoable: Draft | null;
  /** When the draft last reached the account: the one status line then says how long ago. */
  savedAt: number;
  /** The text language shown in the review and the full-page preview. */
  previewLanguage: string;
} = {
  draft: undefined,
  store: undefined,
  step: 1,
  timer: undefined,
  localSaved: true,
  applying: false,
  undoable: null,
  savedAt: 0,
  previewLanguage: new URL(location.href).searchParams.get("text") ?? data.locale,
};

export const value = (id: string) => byId<HTMLInputElement>(id).value;
export const report = (e: unknown) => status(errorMessage(e, t), "error");
export const slugify = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
export const sections = () => [...byId("sections").querySelectorAll<HTMLFieldSetElement>("fieldset.section")];
