// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The petition's address: generated from the title until edited, and checked for availability. */
import { SLUG_PATTERN } from "@petitions/core/slugs";
import { post } from "../../lib/site/api.ts";
import { beginLatestRequest, byId } from "../../lib/site/dom.ts";
import { value, slugify, type Draft, t, editor } from "./context.ts";

let slugTimer: ReturnType<typeof setTimeout> | undefined;
let lastAvailableSlug = "";
/** The availability checks: an answer counts only while no newer check or edit came after it. */
const slugCheck = {};
let slugBaseTitle = "";
// Once the author edits the address, a title change no longer rewrites it.
let slugEdited = false;
const titleSlug = (title: string) => slugify(title).replace(/-+$/, "");
/** A title too short for an address of its own gets a random one of this form. */
const RANDOM_SLUG = /^peticao-[0-9a-f]{8}$/;
export function generatedSlug(title: string): string {
  const normalized = titleSlug(title);
  return normalized.length >= 3 ? normalized : `peticao-${crypto.randomUUID().slice(0, 8)}`;
}
/** Whether `slug` is one `title` gives: its own, or for a title too short for one, a random one. */
const generatedFrom = (slug: string, title: string) =>
  titleSlug(title).length >= 3 ? slug === titleSlug(title) : RANDOM_SLUG.test(slug);
export function updateAutomaticSlug(): void {
  const title = value("title").trim();
  if (!title || title === slugBaseTitle || editor.draft?.pending || slugEdited) return;
  slugBaseTitle = title;
  byId<HTMLInputElement>("slug").value = generatedSlug(title);
  lastAvailableSlug = "";
  beginLatestRequest(slugCheck);
  clearTimeout(slugTimer);
  slugFeedback();
  slugTimer = setTimeout(() => void checkSlug(), 600);
}
function slugFeedback(message = "", error = false): void {
  const field = byId<HTMLInputElement>("slug");
  field.setCustomValidity(error ? message : "");
  field.setAttribute("aria-invalid", String(error));
  const feedback = byId("slug-status");
  feedback.textContent = message;
  feedback.className = error ? "field-error" : "small";
  feedback.setAttribute("role", error ? "alert" : "status");
}
export async function checkSlug(force = false): Promise<boolean> {
  clearTimeout(slugTimer);
  if (!force && lastAvailableSlug === value("slug")) return true;

  const current = beginLatestRequest(slugCheck);
  const candidate = value("slug");
  try {
    if (!SLUG_PATTERN.test(candidate)) return false;
    const result = await post<{ available: boolean }>("/api/slugs/check", { slug: candidate }, true);
    if (!current() || value("slug") !== candidate) return false;
    if (!result.available) {
      slugFeedback(t.t("create.slug.unavailable"), true);
      return false;
    }
    lastAvailableSlug = candidate;
    slugFeedback();
    return true;
  } catch {
    if (current()) slugFeedback(t.t("create.slug.unchecked"));
    return false;
  }
}

/**
 * A draft was chosen: its address counts as edited when it is not one its title would give, and what was said
 * of the previous draft's address goes.
 */
export function resetSlug(draftValues: Draft): void {
  slugBaseTitle = draftValues.title.trim();
  slugEdited = draftValues.title.trim() !== "" && !generatedFrom(draftValues.slug, draftValues.title);
  slugFeedback();
  lastAvailableSlug = "";
  beginLatestRequest(slugCheck);
  clearTimeout(slugTimer);
  void checkSlug(true);
}

/** The author typed in the address: it no longer follows the title, and is checked again after a pause. */
export function slugTyped(): void {
  slugFeedback();
  slugEdited = value("slug") !== "";
  lastAvailableSlug = "";
  beginLatestRequest(slugCheck);
  clearTimeout(slugTimer);
  slugTimer = setTimeout(() => void checkSlug(), 600);
}

/** Check the address again, forgetting that it was available before. */
export async function recheckSlug(): Promise<boolean> {
  lastAvailableSlug = "";
  return await checkSlug(true);
}
