// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The boxes a code is shown in once (views/recovery-code.ts). */

/** A click anywhere on a box copies its code, or selects it where the browser refuses. */
export function makeCodesCopyable(): void {
  for (const box of document.querySelectorAll<HTMLElement>(".recovery-code")) {
    const [code, button] = box.children as unknown as [HTMLElement, HTMLElement];
    const { touch, mouse, copied } = button.dataset;
    const [copy, check, words] = button.children as unknown as [Element, Element, Element];
    const say = (done: boolean) => {
      copy.classList.toggle("hidden", done);
      check.classList.toggle("hidden", !done);
      words.textContent = (done ? copied : matchMedia("(pointer:coarse)").matches ? touch : mouse)!;
    };
    say(false);
    box.onclick = async () => {
      const selection = getSelection()!;
      // Part of the code is being selected by hand.
      if (`${selection}`) return;
      try {
        await navigator.clipboard.writeText(code.textContent!);
        say(true);
        setTimeout(say, 2_000, false);
      } catch {
        selection.selectAllChildren(code);
      }
    };
  }
}
