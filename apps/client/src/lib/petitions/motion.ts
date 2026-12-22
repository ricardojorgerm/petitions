// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The petition page's motion. CSS runs the bar fill, icon bounce and activity rows' arrival from first paint (the bar's
 * real value is in the markup, so a page without this script still shows it); this module glimmers the Sign button,
 * counts the figure up once, and replays the bar when the visitor returns to the tab. Nothing moves under reduced motion.
 */
import { createTranslator } from "@petitions/core/i18n";
import { beginLatestRequest } from "../site/dom.ts";

/** Matches `--fill-delay + --fill-time` in style.css. */
const FILL_END_MS = 400;
const LATER_GLIMMERS = 2;
/** Shorter absences (a click in the address bar, a quick alt-tab) do not replay the sequence. */
const AWAY_BEFORE_REPLAY_MS = 1000;

export function startPetitionMotion(): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const root = document.documentElement;
  root.classList.add("motion");
  // Bars fill when they come into view (CSS holds them while `.motion` is set and they are not yet seen).
  const meters = [...document.querySelectorAll(".meter")];
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries)
      if (entry.isIntersecting) {
        entry.target.classList.add("in-view");
        seen.unobserve(entry.target);
      }
  });
  meters.forEach((element) => seen.observe(element));
  const figure = document.querySelector<HTMLElement>(".count-figure[data-count]");
  if (figure) {
    const target = Number(figure.dataset["count"]);
    const translator = createTranslator(document.documentElement.lang, {});
    const counter = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      counter.disconnect();
      const start = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - start) / 500);
        figure.textContent = translator.number(Math.round(target * (1 - (1 - progress) ** 3)));
        if (progress < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    counter.observe(figure);
  }
  const button = document.querySelector<HTMLElement>(".petition-top-action > .button");
  // The icons bounce once, in CSS, as the bar finishes; they are replayed only on return to the tab.

  // Each play invalidates the glimmers scheduled by the one before.
  const playback = {};
  const start = (replaying: boolean) => {
    const live = beginLatestRequest(playback);
    if (replaying) {
      // Dropping the bar and icon animations for one frame makes CSS start them again.
      root.classList.add("motion-replay");
      void root.offsetWidth;
      root.classList.remove("motion-replay");
    }
    if (!button) return;
    setTimeout(() => {
      if (!live()) return;
      glimmer(button);
      occasionally(LATER_GLIMMERS, 125_000, 225_000, () => glimmer(button), live);
    }, FILL_END_MS);
  };
  start(false);

  let awaySince: number | undefined;
  const leave = () => {
    awaySince ??= Date.now();
  };
  const comeBack = () => {
    if (document.hidden || awaySince === undefined) return;
    const away = Date.now() - awaySince;
    awaySince = undefined;
    if (away >= AWAY_BEFORE_REPLAY_MS) start(true);
  };
  document.addEventListener("visibilitychange", () => (document.hidden ? leave() : comeBack()));
  addEventListener("blur", leave);
  addEventListener("focus", comeBack);
}

/** Restarts a one-shot CSS animation class; the class is removed when it ends. */
function replay(element: Element, className: string): void {
  element.classList.remove(className);
  void element.getBoundingClientRect();
  element.classList.add(className);
  element.addEventListener("animationend", () => element.classList.remove(className), { once: true });
}

function glimmer(button: HTMLElement): void {
  replay(button, "glimmer");
}

/**
 * At most `times` moves (`Infinity` for no limit), at random intervals, skipped while the
 * tab is hidden, and stopped once `alive` turns false.
 */
function occasionally(
  times: number,
  minMs: number,
  maxMs: number,
  move: () => void,
  alive: () => boolean = () => true,
): void {
  if (times <= 0) return;
  setTimeout(
    () => {
      if (!alive()) return;
      if (document.hidden) return occasionally(times, minMs, maxMs, move, alive);
      move();
      occasionally(times - 1, minMs, maxMs, move, alive);
    },
    minMs + Math.random() * (maxMs - minMs),
  );
}
