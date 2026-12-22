// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The sharing controls on a stand-in page: what each control does, whatever was opened or pressed before. */
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { createTranslator } from "@petitions/core";
import { shareMessage } from "@petitions/rendering";

/** A page element, as far as the sharing scripts use one. */
class Part extends EventTarget {
  static focused: Part | undefined;
  private names = new Set<string>();
  classList = {
    contains: (name: string) => this.names.has(name),
    toggle: (name: string, on: boolean) => void (on ? this.names.add(name) : this.names.delete(name)),
  };
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  open = false;
  checked = false;
  value = "";
  selected = false;
  parentElement: Part | undefined;
  firstElementChild: Part | undefined;
  children: unknown[] = [];
  /** What the scripts put just before this part. */
  previous: Part | undefined;
  /** What `querySelector` finds in this part, by selector. */
  found: Record<string, Part> = {};
  readonly tagName: string;
  /** The fieldset whose `disabled` switches this control off. */
  private readonly fieldset: Part | undefined;
  constructor(tagName = "BUTTON", names = "", fieldset?: Part) {
    super();
    this.tagName = tagName;
    this.fieldset = fieldset;
    this.className = names;
  }
  get className() {
    return [...this.names].join(" ");
  }
  set className(names: string) {
    this.names = new Set(names.split(" ").filter(Boolean));
  }
  get shown() {
    return !this.names.has("hidden");
  }
  querySelector(selector: string) {
    return this.found[selector] ?? null;
  }
  closest() {
    return this.parentElement;
  }
  replaceChildren(...children: unknown[]) {
    this.children = children;
  }
  before(part: Part) {
    this.previous = part;
  }
  focus() {
    Part.focused = this;
  }
  select() {
    this.selected = true;
  }
  click() {
    if (this.shown && !this.disabled && !this.fieldset?.disabled) this.dispatchEvent(new Event("click"));
  }
}

const t = createTranslator(
  "pt-PT",
  JSON.parse(readFileSync(new URL("../../../locales/pt-PT.json", import.meta.url), "utf8")) as Record<string, string>,
);
const URL_SHARED = "https://site.test/mais-arvores";
const TITLE = "Mais árvores";

const page = vi.hoisted(() => ({
  status: vi.fn(),
  saved: vi.fn(),
  /** How the next load of the share tools ends. */
  toolsLoad: (): Promise<void> => Promise.resolve(),
}));
vi.mock("../src/lib/site/dom.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/site/dom.ts")>()),
  status: page.status,
  downloadBlob: page.saved,
  element: (tag: string, attributes: Record<string, string> = {}, ...children: unknown[]) => {
    const part = new Part(tag.toUpperCase(), attributes["class"]);
    part.children = children;
    return part;
  },
}));
vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => undefined }));
vi.mock("../src/lib/site/page-script.ts", () => ({ loadPageScript: () => page.toolsLoad() }));
vi.mock("../src/lib/sharing/support-badge.ts", () => ({ bindSupportBadge: vi.fn() }));
vi.mock("../src/workers/messaging.ts", () => ({
  operationWorker: () => ({ call: async () => new Uint8Array([37]), stop() {} }),
}));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  page.status.mockClear();
  page.saved.mockClear();
  page.toolsLoad = () => Promise.resolve();
  Part.focused = undefined;
});

type SectionName = "share-badge" | "share-words" | "share-print";
const SECTIONS: SectionName[] = ["share-badge", "share-words", "share-print"];

/**
 * The success screen's controls as the server renders them (views/share.ts), on a device with or without a share
 * sheet. The share tools "load" as the real script does: by binding the sections' controls, once.
 */
async function successScreen({ sheet = true } = {}) {
  const parts = new Map<string, Part>();
  const container = new Part("DIV");
  container.dataset["title"] = TITLE;
  const add = (id: string, part: Part) => parts.set(id, part).get(id)!;
  const linkBox = new Part("DIV", "hidden");
  linkBox.parentElement = container;
  const input = add("share-url", new Part("INPUT"));
  input.value = URL_SHARED;
  input.parentElement = linkBox;
  input.closest = () => container;
  add("share-native", new Part("BUTTON", "hidden"));
  add("copy-share", new Part("BUTTON", "secondary hidden"));
  const section = (id: SectionName, hidden = "") => {
    const details = add(id, new Part("DETAILS", `disclosure ${hidden}`));
    const tools = new Part("FIELDSET");
    tools.disabled = true;
    details.found = { fieldset: tools, summary: new Part("SUMMARY") };
    return tools;
  };
  section("share-badge");
  const words = section("share-words", "hidden");
  const print = section("share-print");
  add("share-supported", new Part("INPUT", "", words));
  const message = add("share-message", new Part("TEXTAREA", "", words));
  message.parentElement = words;
  add("share-message-send", new Part("BUTTON", "secondary hidden", words));
  add("share-message-copy", new Part("BUTTON", "secondary", words));
  add("share-card", new Part("BUTTON", "secondary", words));
  const preview = add("share-preview", new Part("DIV", "hidden"));
  preview.firstElementChild = new Part("DIV");
  add("share-card-save", new Part("BUTTON", "secondary", words));
  add("share-flyer", new Part("BUTTON", "secondary hidden", print));
  // The site's own picture of the QR code is a link, so the card comes from the site too.
  add("share-qr", new Part("A", "button secondary", print));
  Object.assign(container, { querySelectorAll: () => SECTIONS.map((id) => parts.get(id)) });

  const copied = vi.fn(async (_text: string) => undefined);
  const shared = vi.fn(async (_data: ShareData) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copied }, ...(sheet ? { share: shared } : {}) });
  vi.stubGlobal("document", {
    getElementById: (id: string) => parts.get(id) ?? null,
    querySelector: () => null,
    documentElement: { lang: "pt-PT" },
    addEventListener() {},
  });
  const cardPicture = new Blob(["card"]);
  vi.stubGlobal("fetch", async () => ({ ok: true, blob: async () => cardPicture }));

  const { bindSharing } = await import("../src/lib/sharing/sharing.ts");
  const { bindRichSharing } = await import("../src/lib/sharing/assets.ts");
  let loaded = false;
  /** The tools' script arrives, or fails to, as `outcome` says; once arrived it has run, and does not run again. */
  const loadsWith = (outcome: () => Promise<void>) => {
    page.toolsLoad = () =>
      outcome().then(() => {
        if (!loaded) bindRichSharing(t);
        loaded = true;
      });
  };
  loadsWith(page.toolsLoad);
  bindSharing(t);

  const part = (id: string) => parts.get(id)!;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    part,
    copied,
    shared,
    cardPicture,
    settle,
    /** The connection is back: the next load arrives. */
    connect: () => loadsWith(() => Promise.resolve()),
    tools: (id: SectionName) => part(id).found["fieldset"]!,
    /** The notice a section shows when its tools did not load, and the button under it. */
    failure: (id: SectionName) => part(id).found["fieldset"]!.previous!,
    retry: (id: SectionName) =>
      part(id).found["fieldset"]!.previous!.children.find(
        (child): child is Part => child instanceof Part && child.tagName === "BUTTON",
      )!,
    /** Opens a section as a press on its summary does. */
    async open(id: SectionName) {
      part(id).open = true;
      part(id).dispatchEvent(new Event("toggle"));
      await settle();
    },
    /** Each section's state, to compare before and after something else happens. */
    sections: () =>
      SECTIONS.map((id) => ({
        id,
        open: part(id).open,
        off: part(id).found["fieldset"]!.disabled,
        failed: part(id).found["fieldset"]!.previous!.shown,
      })),
  };
}

it("offers the share button only where the device has a share sheet, and copying leads where it has none", async () => {
  const withSheet = await successScreen({ sheet: true });
  expect(withSheet.part("share-native").shown).toBe(true);
  expect(withSheet.part("share-native").classList.contains("secondary")).toBe(false);
  expect(withSheet.part("copy-share").shown).toBe(true);
  expect(withSheet.part("copy-share").classList.contains("secondary")).toBe(true);
  withSheet.part("share-native").click();
  expect(withSheet.shared).toHaveBeenCalledWith({
    title: TITLE,
    text: `${TITLE}\n${t.t("share.petitionInvitation")}`,
    url: URL_SHARED,
  });
  expect(withSheet.copied).not.toHaveBeenCalled();

  vi.resetModules();
  const without = await successScreen({ sheet: false });
  expect(without.part("share-native").shown).toBe(false);
  expect(without.part("copy-share").shown).toBe(true);
  expect(without.part("copy-share").classList.contains("secondary")).toBe(false);
  // Pressing where the share button would be does nothing: no link is copied in its place.
  without.part("share-native").click();
  without.part("copy-share").click();
  await without.settle();
  expect(without.copied.mock.calls).toEqual([[URL_SHARED]]);
  expect(page.status).toHaveBeenLastCalledWith(t.t("share.copied"), "ok", "status");
  // The message's own share button is not offered either.
  await without.open("share-words");
  expect(without.part("share-message-send").shown).toBe(false);
});

it("shows the link to copy by hand where the browser refuses the clipboard", async () => {
  const screen = await successScreen();
  screen.copied.mockRejectedValue(new Error("refused"));
  screen.part("copy-share").click();
  await screen.settle();
  expect(screen.part("share-url").parentElement!.shown).toBe(true);
  expect(screen.part("share-url").selected).toBe(true);
  expect(page.status).toHaveBeenLastCalledWith(t.t("share.copyManual"), "info", "status");
});

const ORDERS: SectionName[][] = [
  ["share-badge", "share-words", "share-print"],
  ["share-badge", "share-print", "share-words"],
  ["share-words", "share-badge", "share-print"],
  ["share-words", "share-print", "share-badge"],
  ["share-print", "share-badge", "share-words"],
  ["share-print", "share-words", "share-badge"],
];
it.each(ORDERS)("each control does its one action with the sections opened as %s, %s, %s", async (...order) => {
  const screen = await successScreen();
  for (const id of order) await screen.open(id);
  const message = screen.part("share-message");
  const worded = (lead: string) => shareMessage(t, { lead: t.t(lead), title: TITLE, url: URL_SHARED });
  expect(message.value).toBe(worded("share.neutral"));

  screen.part("copy-share").click();
  await screen.settle();
  expect(screen.copied).toHaveBeenLastCalledWith(URL_SHARED);

  screen.part("share-native").click();
  expect(screen.shared).toHaveBeenLastCalledWith(expect.objectContaining({ url: URL_SHARED, title: TITLE }));
  expect(screen.shared.mock.lastCall![0].text).not.toContain(URL_SHARED);

  // The tick writes the message with or without "I signed", and nothing else.
  const tick = screen.part("share-supported");
  tick.checked = true;
  tick.dispatchEvent(new Event("change"));
  const signed = worded("share.supported");
  expect(message.value).toBe(signed);

  screen.part("share-message-send").click();
  expect(screen.shared).toHaveBeenLastCalledWith({ title: TITLE, text: signed, url: URL_SHARED });
  screen.part("share-message-copy").click();
  await screen.settle();
  expect(screen.copied).toHaveBeenLastCalledWith(signed);

  // The card shows first, and its own button saves it.
  expect(screen.part("share-preview").shown).toBe(false);
  screen.part("share-card").click();
  await screen.settle();
  expect(screen.part("share-preview").shown).toBe(true);
  expect(page.saved).not.toHaveBeenCalled();
  screen.part("share-card-save").click();
  expect(page.saved).toHaveBeenLastCalledWith(screen.cardPicture, "mais-arvores-card.png");

  screen.part("share-flyer").click();
  await screen.settle();
  expect(page.saved).toHaveBeenCalledTimes(2);
  expect(page.saved.mock.lastCall![1]).toBe("mais-arvores-flyer-a5.pdf");

  // Used after everything else, the two main buttons still do what they did.
  screen.part("copy-share").click();
  await screen.settle();
  expect(screen.copied).toHaveBeenLastCalledWith(URL_SHARED);
  expect(screen.copied).toHaveBeenCalledTimes(3);
  expect(screen.shared).toHaveBeenCalledTimes(2);
});

it("opening a section leaves the other sections and the main buttons as they were", async () => {
  const screen = await successScreen();
  const main = () => ["share-native", "copy-share"].map((id) => screen.part(id).className);
  const before = { sections: screen.sections(), main: main() };
  expect(before.sections.every((section) => !section.open && section.off)).toBe(true);

  await screen.open("share-words");
  expect(screen.sections()).toEqual([
    before.sections[0],
    { id: "share-words", open: true, off: false, failed: false },
    before.sections[2],
  ]);
  expect(main()).toEqual(before.main);
  // A control of a section that was not opened does nothing yet.
  screen.part("share-flyer").click();
  await screen.settle();
  expect(page.saved).not.toHaveBeenCalled();

  await screen.open("share-print");
  expect(screen.sections()).toEqual([
    before.sections[0],
    { id: "share-words", open: true, off: false, failed: false },
    { id: "share-print", open: true, off: false, failed: false },
  ]);
  expect(main()).toEqual(before.main);
});

it("says inside the section that its tools did not load, and loads them on the retry", async () => {
  page.toolsLoad = () => Promise.reject(new Error("offline"));
  const screen = await successScreen();
  const others = () => screen.sections().filter((section) => section.id !== "share-print");
  const untouched = others();

  await screen.open("share-print");
  expect(screen.failure("share-print").shown).toBe(true);
  expect(screen.tools("share-print").disabled).toBe(true);
  expect(others()).toEqual(untouched);
  screen.part("share-flyer").click();
  await screen.settle();
  expect(page.saved).not.toHaveBeenCalled();

  screen.connect();
  screen.retry("share-print").click();
  await screen.settle();
  expect(screen.failure("share-print").shown).toBe(false);
  expect(screen.tools("share-print").disabled).toBe(false);
  expect(Part.focused).toBe(screen.part("share-print").found["summary"]);
  expect(others()).toEqual(untouched);
  screen.part("share-flyer").click();
  await screen.settle();
  expect(page.saved.mock.lastCall![1]).toBe("mais-arvores-flyer-a5.pdf");
});
