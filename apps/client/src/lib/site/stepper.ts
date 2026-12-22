// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Steps that read one at a time: Previous and Next (or the arrow keys) move between them, focus stays on the button
 * pressed, and a polite live region reads the new step. The controls are the template that follows the list. Without
 * this script the steps stay one ordered list.
 */
export function startStepper(steps: HTMLElement): void {
  const template = steps.nextElementSibling;
  if (!(template instanceof HTMLTemplateElement)) return;
  const items = [...steps.children] as HTMLElement[];
  const controls = template.content.cloneNode(true) as DocumentFragment;
  const [previous, next] = [...controls.querySelectorAll("button")] as HTMLButtonElement[];
  const dotRow = controls.querySelector(".help-dots")!;
  const dots = items.map(() => dotRow.appendChild(document.createElement("span")));
  const live = controls.querySelector("[aria-live]")!;
  const count = controls.querySelector(".muted")!;
  const format = count.textContent!;
  let current = 0;
  const show = (index: number, announce: boolean) => {
    current = Math.max(0, Math.min(items.length - 1, index));
    items.forEach((item, at) => item.classList.toggle("current", at === current));
    dots.forEach((dot, at) => {
      dot.classList.toggle("done", at < current);
      dot.classList.toggle("current", at === current);
    });
    // aria-disabled, not disabled: the button keeps focus at either end.
    count.textContent = `${format.replace("{step}", String(current + 1)).replace("{total}", String(items.length))} `;
    items[current]!.querySelector("p")?.prepend(count);
    previous!.setAttribute("aria-disabled", String(current === 0));
    next!.setAttribute("aria-disabled", String(current === items.length - 1));
    if (announce) live.textContent = items[current]!.textContent!.replace(/\s+/g, " ").trim();
  };
  const move = (by: number) => {
    if (current + by >= 0 && current + by < items.length) show(current + by, true);
  };
  for (const button of [previous!, next!]) button.addEventListener("click", () => move(Number(button.dataset["move"])));
  controls.firstElementChild!.addEventListener("keydown", (event) => {
    const key = (event as KeyboardEvent).key;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      move(key === "ArrowLeft" ? -1 : 1);
    }
  });
  show(0, false);
  steps.classList.add("is-stepper");
  steps.before(controls);
}
