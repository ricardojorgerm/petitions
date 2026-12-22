// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Small DOM helpers. No framework: pages reveal steps by toggling `hidden`. */
import { splitLead } from "@petitions/rendering";

/** The site's path of a petition, its slug one encoded segment, followed by `tail` (such as "/assinar"). */
export const petitionPath = (slug: string, tail = "") => `/${encodeURIComponent(slug)}${tail}`;

/** The element with `id`; throws when the page lacks it, since the page's markup always carries it. */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`#${id} missing`);
  return element as T;
}

function maybeById<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function show(element: HTMLElement, visible = true): void {
  element.classList.toggle("hidden", !visible);
  element.hidden = false;
}

export function hide(element: HTMLElement): void {
  show(element, false);
}

export type StatusKind = "info" | "ok" | "warn" | "error";

/**
 * The button the person last pressed (or the form's submit button). A message that follows from it is
 * shown right after it, where they are looking, not at the top of the page.
 */
let lastButton: HTMLElement | undefined;
if (typeof document !== "undefined") {
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target.closest("button, input[type=submit]") : null;
      if (target instanceof HTMLElement) lastButton = target;
    },
    true,
  );
  document.addEventListener(
    "submit",
    (event) => {
      if (event.submitter instanceof HTMLElement) lastButton = event.submitter;
    },
    true,
  );
}
/** Where each region was in the page's markup: its place when no pressed button is in view. */
const homes = new WeakMap<HTMLElement, { parent: Node; next: Node | null }>();
/** The latest write to each region: a delayed fill gives way to a newer message. */
const writes = new WeakMap<HTMLElement, number>();

/** Each region by id, kept even while it is out of the page, so a message never goes nowhere. */
const regions = new Map<string, HTMLElement>();

function goHome(region: HTMLElement): boolean {
  const home = homes.get(region);
  if (!home || region.parentNode === home.parent) return false;
  home.parent.insertBefore(region, home.next?.parentNode === home.parent ? home.next : null);
  return true;
}

/**
 * A region placed beside a button leaves the page if that part is redrawn (a list re-rendered, a step
 * replaced). It then goes back to its place in the markup, with its message.
 */
let watching = false;
function watchForRemoval(): void {
  if (watching || typeof MutationObserver === "undefined") return;
  watching = true;
  new MutationObserver(() => {
    for (const region of regions.values()) if (!region.isConnected) goHome(region);
  }).observe(document.documentElement, { childList: true, subtree: true });
}

/** Puts the region after the pressed button (or its group); true when it moved. */
function placeRegion(region: HTMLElement): boolean {
  if (!homes.has(region) && region.parentNode)
    homes.set(region, { parent: region.parentNode, next: region.nextSibling });
  watchForRemoval();
  const button = lastButton?.isConnected && lastButton.getClientRects().length > 0 ? lastButton : undefined;
  // A button in a list item goes after the whole list: items are redrawn, the list itself stays.
  const anchor = button
    ? (button.closest("li")?.parentElement ?? button.closest(".actions, .account-entry") ?? button)
    : undefined;
  if (anchor) {
    if (anchor.nextElementSibling === region) return false;
    anchor.after(region);
    return true;
  }
  return goHome(region);
}

/** A status message can put a short outcome on its own first line, followed by the explanation. */
export function setStatusText(target: HTMLElement, message: string): void {
  const split = splitLead(message);
  if (split) target.replaceChildren(element("strong", {}, split.lead), " ", split.rest);
  else target.textContent = message;
}

/**
 * A feature that adds to the messages it recognises (the passkey help under a passkey problem) says so here when
 * its script loads, so pages that never need it do not carry it.
 */
let decorateStatus: ((region: HTMLElement, message: string, kind: StatusKind) => void) | undefined;
export function onStatusShown(decorate: NonNullable<typeof decorateStatus>): void {
  decorateStatus = decorate;
}

/** Writes to the page's aria-live status region, placed right after the button that led to it. */
export function status(message: string, kind: StatusKind = "info", id = "status"): void {
  const region = regions.get(id) ?? maybeById(id);
  if (!region) return;
  regions.set(id, region);
  if (!region.isConnected) goHome(region);
  const write = (writes.get(region) ?? 0) + 1;
  writes.set(region, write);
  const fill = () => {
    if (writes.get(region) !== write) return;
    region.className = `notice${kind === "info" ? "" : ` ${kind}`}`;
    // Problems interrupt (alert); progress and success are announced politely (status).
    region.setAttribute("role", kind === "error" ? "alert" : "status");
    setStatusText(region, message);
    show(region, message !== "");
    decorateStatus?.(region, message, kind);
  };
  if (message !== "" && id === "status" && placeRegion(region)) {
    // A region that has just moved is not reliably announced: empty it, move it, then fill it.
    region.textContent = "";
    // Shown at once: a hidden region cannot be given focus.
    show(region);
    setTimeout(fill, 50);
  } else fill();
}

/**
 * Clears the status line when it still shows a problem: an error from an earlier attempt must not outlive a success.
 */
export function clearStatusProblem(id = "status"): void {
  if (maybeById(id)?.classList.contains("error")) status("", "info", id);
}

/** A control that can be busy: a button, or a fieldset whose controls wait together. */
export type Busy = HTMLButtonElement | HTMLFieldSetElement;
export function setBusy(target: Busy, busy: boolean): void {
  target.disabled = busy;
  target.setAttribute("aria-busy", String(busy));
}

/** The controls whose work is running now. */
const working = new WeakSet<Busy>();

/**
 * Marks `targets` busy while `work` runs, and clears them however it ends. While any of them is still busy with
 * earlier work (a second Enter in a form whose button is busy, say), nothing runs and the answer is `undefined`.
 */
export async function withBusy<T>(targets: Busy | readonly Busy[], work: () => Promise<T>): Promise<T | undefined> {
  const all: readonly Busy[] = "disabled" in targets ? [targets] : targets;
  if (all.some((target) => working.has(target))) return undefined;
  for (const target of all) {
    working.add(target);
    setBusy(target, true);
  }
  try {
    return await work();
  } finally {
    for (const target of all) {
      working.delete(target);
      setBusy(target, false);
    }
  }
}

/**
 * Only the latest work started for a part of the page may draw into it: an earlier, slower answer must not replace a
 * newer one. `beginLatestRequest(part)` is called when the work starts, or when what is still on its way should no
 * longer count; the check it returns says whether that work is still the newest for the part.
 */
const requests = new WeakMap<object, number>();
export function beginLatestRequest(part: object): () => boolean {
  const request = (requests.get(part) ?? 0) + 1;
  requests.set(part, request);
  return () => requests.get(part) === request;
}

/** Replaces `node`'s children with `markup`, parsed apart from the page so that no script in it runs. */
export function replaceWithMarkup(node: Element, markup: string): void {
  node.replaceChildren(...new DOMParser().parseFromString(markup, "text/html").body.childNodes);
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

/** Whether `error` is the person (or the page) calling the work off: an abort, which is not a failure. */
export const wasCancelled = (error: unknown): boolean => error instanceof DOMException && error.name === "AbortError";

/** The system share sheet, else `fallback`; called in the click, so the browser counts it as the person's action. */
export function shareOrElse(data: ShareData, fallback: () => void): void {
  if (typeof navigator.share !== "function") return fallback();
  void navigator.share(data).catch((error: unknown) => {
    // Closing the sheet is the person's choice, not a failure.
    if (!(error instanceof DOMException && error.name === "AbortError")) fallback();
  });
}

/** A plain primary click, which opens a link in this tab: no modifier asks for another tab, window or download. */
export const isPlainClick = (event: MouseEvent): boolean =>
  event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;

/** Saves a file the page made, under `name`; its address is released a minute later. */
export function downloadBlob(blob: Blob, name: string): void {
  const link = element("a", { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** Saved details or a draft can be restored before a lazy module upgrades its element: the value is set again. */
export function restorePreUpgradeValue<T>(node: HTMLElement & { value: T }): void {
  if (!Object.hasOwn(node, "value")) return;
  const value = node.value;
  Reflect.deleteProperty(node, "value");
  node.value = value;
}

/** After this long, the progress bar adds a note that some devices take longer, and why. */
const SLOW_MILLISECONDS = 10_000;
let progressStarted: number | undefined;

export function progress(percent: number, label: string): void {
  const box = maybeById("proof-progress");
  if (!box) return;
  show(box);
  progressStarted ??= performance.now();
  byId<HTMLProgressElement>("progress-bar").value = Math.round(percent);
  byId("progress-label").textContent = label;
  const slow = maybeById("progress-slow");
  const late = percent < 100 && performance.now() - progressStarted > SLOW_MILLISECONDS;
  if (slow && late && !slow.textContent) slow.textContent = slow.dataset["message"] ?? ""; // announced once
  if (slow) show(slow, late);
  if (percent >= 100) {
    progressStarted = undefined;
    if (slow) slow.textContent = "";
  }
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Focus an explicitly requested destination without opening a mobile keyboard. */
export function focusSection(target: HTMLElement, scrollTarget = target): void {
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const anchor = scrollTarget.classList.contains("signing-header")
    ? (scrollTarget.parentElement ?? scrollTarget)
    : scrollTarget;
  anchor.scrollIntoView({ block: "start", behavior: "instant" });
}
