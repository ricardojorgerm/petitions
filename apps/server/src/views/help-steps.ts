// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One small hand-drawn pencil drawing per step of "How a signature works, in plain words" and of the passkey help.
 * The drawings are decorative and carry no text; their colours come from `.help-steps svg` in style.css.
 */
import { html, icon, raw, type SafeHtml } from "@petitions/rendering";
import type { Translator } from "@petitions/core";

type Point = [number, number];
export type Group = [className: string, paths: string[]];
/** A group of strokes, or a placed seal. */
export type Part = Group | SafeHtml;

/** A tiny seeded generator, so every drawing has the same wobble on every request. */
function generator(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
}

/** Whole units, written as short as SVG allows: a minus sign needs no space before it. */
const numbers = (values: number[]) =>
  values
    .map((value) => Math.round(value) || 0)
    .map((value, index) => (index > 0 && value >= 0 ? " " : "") + value)
    .join("");
const round = ([x, y]: Point): Point => [Math.round(x), Math.round(y)];

/**
 * Pencil strokes: lines that bow and overshoot a little, boxes that cross at the corners, loops that over-close.
 * The paths are written in whole units and relative steps, which keeps the help page light.
 */
function pencil(seed: number) {
  const jitter = generator(seed);
  const wobble = (amount = 1.2) => jitter() * amount;
  // How far the drawing reaches up and down, so it can sit in the middle of its frame.
  const reach = [Infinity, -Infinity];
  const track = (point: Point) => {
    reach[0] = Math.min(reach[0]!, point[1]);
    reach[1] = Math.max(reach[1]!, point[1]);
    return point;
  };
  const shake = ([x, y]: Point, amount: number) => track(round([x + wobble(amount), y + wobble(amount)]));
  /** Strokes through the points, each bowing slightly. */
  const strokes = (points: Point[], bend = 0.08) => {
    let pen = shake(points[0]!, 1.4);
    let d = `M${numbers(pen)}`;
    for (const point of points.slice(1)) {
      const end = shake(point, 1.4);
      const length = Math.hypot(end[0] - pen[0], end[1] - pen[1]) || 1;
      const bow = wobble(Math.min(5, length * bend));
      const control = round([
        (pen[0] + end[0]) / 2 + ((pen[1] - end[1]) / length) * bow,
        (pen[1] + end[1]) / 2 + ((end[0] - pen[0]) / length) * bow,
      ]);
      d +=
        Math.abs(bow) < 1
          ? `l${numbers([end[0] - pen[0], end[1] - pen[1]])}`
          : `q${numbers([control[0] - pen[0], control[1] - pen[1], end[0] - pen[0], end[1] - pen[1]])}`;
      pen = end;
    }
    return d;
  };
  /** A smooth curve through the points (Catmull–Rom, drawn as cubic Béziers). */
  const smooth = (points: Point[], amount: number) => {
    const at = points.map((point) => shake(point, amount));
    let d = `M${numbers(at[0]!)}`;
    for (let index = 0; index < at.length - 1; index++) {
      const [p0, p1, p2, p3] = [
        at[index - 1] ?? at[index]!,
        at[index]!,
        at[index + 1]!,
        at[index + 2] ?? at[index + 1]!,
      ];
      d += `c${numbers([(p2[0] - p0[0]) / 6, (p2[1] - p0[1]) / 6, p2[0] - p1[0] - (p3[0] - p1[0]) / 6, p2[1] - p1[1] - (p3[1] - p1[1]) / 6, p2[0] - p1[0], p2[1] - p1[1]])}`;
    }
    return d;
  };
  return {
    /** Where the drawing's frame starts, so a drawing `height` tall sits in its middle. */
    top: (height: number) => Math.round((reach[0]! + reach[1]! - height) / 2),
    /** A hand-drawn curve through the points. */
    curve: (...points: Point[]) => smooth(points, 1.2),
    /** Straight strokes joined point to point. */
    line: (...points: Point[]) => strokes(points),
    /** Two strokes, each a little past the corner where it ends, so they cross there as a pencil's do. */
    box: (x: number, y: number, width: number, height: number, over = 2.5) =>
      strokes([
        [x - over, y],
        [x + width, y],
        [x + width, y + height + over],
      ]) +
      strokes([
        [x + width + over, y + height],
        [x, y + height],
        [x, y - over],
      ]),
    /** An oval in two arcs of slightly different size, closing a little past where it started. */
    loop: (cx: number, cy: number, rx: number, ry = rx) => {
      const start = jitter() * 4;
      const at = (angle: number, grow = 1) =>
        track(round([cx + Math.cos(angle) * rx * grow, cy + Math.sin(angle) * ry * grow]));
      const [from, middle, end] = [at(start), at(start + Math.PI, 1.04), at(start + 2.12 * Math.PI)];
      return `M${numbers(from)}a${numbers([rx, ry, 0, 0, 1, middle[0] - from[0], middle[1] - from[1]])}a${numbers([rx, ry, 0, 1, 1, end[0] - middle[0], end[1] - middle[1]])}`;
    },
    /** Light diagonal hatching inside a box. */
    hatch: (x: number, y: number, width: number, height: number, gap = 5) => {
      let d = "";
      for (let offset = gap; offset < width + height; offset += gap) {
        const from = shake([x + Math.max(0, offset - height), y + Math.min(height, offset)], 0.5);
        const to = shake([x + Math.min(width, offset), y + Math.max(0, offset - width)], 0.5);
        d += `M${numbers(from)}l${numbers([to[0] - from[0], to[1] - from[1]])}`;
      }
      return d;
    },
  };
}

export type Pencil = ReturnType<typeof pencil>;

/**
 * An envelope seen from the front: its body and closed flap; or opened, with the pocket's folds and the flap
 * standing up (`flap`) or folded away behind it (`pocket`).
 */
const envelope = (p: Pencil, x: number, y: number, width: number, height: number, open?: "flap" | "pocket") => [
  p.box(x, y, width, height),
  open
    ? p.line([x, y + height], [x + width / 2, y + height * 0.45], [x + width, y + height])
    : p.line([x, y], [x + width / 2, y + height * 0.55], [x + width, y]),
  ...(open === "flap" ? [p.line([x, y], [x + width / 2, y - height * 0.55], [x + width, y])] : []),
];

/** A key lying on its side: a ring, a shaft and two teeth. */
export const key = (p: Pencil, x: number, y: number) => [
  p.loop(x, y, 6),
  p.line([x + 6, y], [x + 30, y]),
  p.line([x + 24, y], [x + 24, y + 6]),
  p.line([x + 29, y], [x + 29, y + 5]),
];

/** A stamp: a closed outline (filled with the paper colour, so it sits on top) and a picture frame inside. */
const stamp = (p: Pencil, x: number, y: number) => [
  p.line([x, y], [x + 17, y], [x + 17, y + 20], [x, y + 20], [x, y]),
  p.line([x + 4, y + 4], [x + 13, y + 4], [x + 13, y + 16], [x + 4, y + 16], [x + 4, y + 4]),
];

/** A post box on its post: a rounded top, a slot. Its foot stands on the ground line at y = 108. */
const postBox = (p: Pencil, x: number, y: number) => [
  p.curve([x, y + 44], [x, y + 14], [x + 5, y + 4], [x + 17, y], [x + 29, y + 4], [x + 34, y + 14], [x + 34, y + 44]),
  p.line([x - 2, y + 44], [x + 36, y + 44]),
  p.line([x + 7, y + 17], [x + 27, y + 17], [x + 27, y + 21], [x + 7, y + 21], [x + 7, y + 17]),
  p.line([x + 13, y + 44], [x + 13, 108]),
  p.line([x + 21, y + 44], [x + 21, 108]),
];

/** A sheet of paper with ruled lines. */
const sheet = (p: Pencil, x: number, y: number, width: number, height: number, rows: number) => [
  p.box(x, y, width, height, 1),
  ...Array.from({ length: rows }, (_, index) =>
    p.line([x + 6, y + 10 + index * 8], [x + width - 6 - (index % 3) * 6, y + 10 + index * 8]),
  ),
];

/** A plain anonymous card: a head with no face, and a line where a name would be (it is not). */
const card = (p: Pencil, x: number, y: number, width = 30, height = 40) => [
  p.box(x, y, width, height, 1),
  p.loop(x + width / 2, y + height * 0.36, width * 0.17),
  p.line([x + width * 0.25, y + height * 0.72], [x + width * 0.75, y + height * 0.72]),
];

/** A gear: eight square teeth around a ring, and a hub. */
const gear = (p: Pencil, cx: number, cy: number, radius: number) => {
  const at = (degrees: number, r: number): Point => [
    cx + Math.cos((degrees * Math.PI) / 180) * r,
    cy + Math.sin((degrees * Math.PI) / 180) * r,
  ];
  const outline = Array.from({ length: 8 }, (_, tooth) => [
    at(tooth * 45 - 15, radius),
    at(tooth * 45 - 10, radius + 5),
    at(tooth * 45 + 10, radius + 5),
    at(tooth * 45 + 15, radius),
  ]).flat();
  return [p.line(...outline, outline[0]!), p.loop(cx, cy, radius * 0.35)];
};

/**
 * The wax seal, centred on 0,0: a round blob with a wavy edge, and a keyhole knocked out of it (its own seeded
 * pencil, so it is the same seal on every envelope).
 */
const SEAL = (() => {
  const p = pencil(3);
  const edge = Array.from({ length: 11 }, (_, index) => {
    const angle = (index / 10) * Math.PI * 2;
    const r = index % 2 ? 7.6 : 9;
    return [Math.cos(angle) * r, Math.sin(angle) * r] as Point;
  });
  return `<defs><path id="help-seal" d="${p.curve(...edge, edge[1]!)}M-1 1a2.5 2.5 0 1 1 2 0l1 5h-4z" fill-rule="evenodd" pathLength="1"/></defs>`;
})();

/** A seal at x, y; `className` adds how it arrives (`press`, or the move of the envelope it is on). */
const seal = (x: number, y: number, className = "") =>
  raw(`<use href="#help-seal" class="seal${className && ` ${className}`}" x="${x}" y="${y}"/>`);

type Draw = (p: Pencil) => Part[];
/** The nine drawings by name, in step order: groups of strokes and seals, drawn in this order. */
const DRAWINGS: Record<string, Draw> = {
  // 1. The author publishes an open envelope (not sealed yet) and keeps the key.
  envelope: (p) => [
    ["ink mv-rise", envelope(p, 34, 54, 72, 46, "flap")],
    ["soft mv-rise", [p.hatch(35, 82, 70, 17, 8)]],
    [
      "ink",
      [
        p.line([10, 108], [190, 108]),
        p.loop(150, 42, 10),
        p.curve([128, 82], [134, 64], [150, 58], [166, 64], [172, 82]),
      ],
    ],
    ["mark", key(p, 140, 96)],
  ],
  // 2. Your details go into the envelope on your own laptop, and the seal is pressed on it.
  seal: (p) => [
    ["ink", [p.box(52, 14, 96, 66), p.line([40, 92], [52, 80], [148, 80], [160, 92], [40, 92])]],
    [
      "ink mv-drop",
      [p.line([84, 54], [84, 24], [116, 24], [116, 54]), p.line([90, 33], [110, 33]), p.line([90, 40], [106, 40])],
    ],
    ["mark", envelope(p, 76, 50, 48, 24)],
    seal(100, 63, "press"),
  ],
  // 3. The sealed envelope goes to the site with a one-time stamp.
  post: (p) => [
    ["ink", [p.line([10, 108], [190, 108]), ...postBox(p, 148, 34)]],
    [
      "ink mv-slide",
      [
        ...envelope(p, 40, 50, 74, 46),
        p.line([12, 62], [28, 62]),
        p.line([18, 74], [30, 74]),
        p.line([12, 86], [26, 86]),
      ],
    ],
    seal(77, 75, "mv-slide"),
    ["mark mv-land paper", stamp(p, 91, 55)],
  ],
  // 4. A public list confirms it arrived: reference codes, one new line, no names; the envelope stays sealed.
  list: (p) => [
    ["ink", [p.box(56, 10, 88, 100, 1.5), p.line([56, 20], [144, 20])]],
    [
      "ink",
      [32, 46, 60, 74].map((y) => p.line([66, y], [80, y]) + p.line([86, y], [110, y]) + p.line([116, y], [126, y])),
    ],
    [
      "mark mv-rise",
      [
        p.line([66, 90], [80, 90]) + p.line([86, 90], [110, 90]) + p.line([116, 90], [126, 90]),
        p.line([156, 88], [161, 94], [172, 80]),
      ],
    ],
    ["ink", envelope(p, 152, 36, 36, 24)],
    seal(170, 49),
  ],
  // 5. Only the author's key opens the seal: it turns in the keyhole, the paper comes out, the list comes together.
  open: (p) => [
    ["ink", envelope(p, 64, 62, 48, 34, "pocket")],
    ["mark mv-slide", key(p, 58, 77)],
    seal(88, 77),
    ["ink", [p.line([85, 70], [89, 75], [86, 79], [90, 84])]],
    [
      "ink mv-rise",
      [p.line([74, 66], [74, 36], [102, 36], [102, 66]), p.line([80, 44], [96, 44]), p.line([80, 51], [92, 51])],
    ],
    ["ink", [...sheet(p, 148, 30, 40, 66, 6), p.line([122, 60], [138, 60]), p.line([133, 55], [139, 60], [133, 65])]],
  ],
  // 6. You can take your signature back: the sealed envelope comes back out of the post box.
  return: (p) => [
    ["ink", [p.line([10, 108], [190, 108]), ...postBox(p, 148, 34)]],
    ["ink mv-back", envelope(p, 62, 56, 60, 38)],
    seal(92, 77, "mv-back"),
    ["mark", [p.curve([160, 28], [140, 12], [110, 10], [86, 22]), p.line([94, 13], [86, 22], [96, 29])]],
  ],
  // 7. An account gives you a members' pass: one card among identical ones, shown without saying whose.
  pass: (p) => [
    ["soft", [...card(p, 14, 18), ...card(p, 156, 18), ...card(p, 34, 66), ...card(p, 136, 66)]],
    ["mark mv-rise", [...card(p, 80, 44, 40, 56), p.loop(120, 44, 8), p.line([116, 44], [119, 47], [124, 40])]],
  ],
  // 8. A private mark: the same twice on one petition (tied together), a different one on another petition.
  mark: (p) => [
    ["ink", [...sheet(p, 22, 14, 64, 92, 3), ...sheet(p, 114, 14, 64, 92, 3)]],
    ["mark mv-land", [p.loop(42, 66, 7), p.loop(42, 88, 7)]],
    ["soft", [p.curve([52, 64], [60, 70], [61, 77], [60, 84], [52, 90])]],
    ["mark mv-land", [p.line([146, 62], [156, 80], [136, 80], [146, 62])]],
  ],
  // 9. Your device does the work: the phone turns the gear, the progress fills, done.
  device: (p) => [
    ["ink", [p.box(74, 8, 52, 104, 1.5), p.line([94, 102], [106, 102]), p.box(84, 74, 32, 8, 1)]],
    ["mark mv-turn", gear(p, 100, 44, 15)],
    ["soft", [p.hatch(85, 75, 22, 6, 3)]],
    ["mark", [p.line([140, 56], [146, 63], [160, 46])]],
  ],
};

/** A drawing's opening tag, in its frame, and its strokes; `stepList` closes it. */
export type Figure = readonly [open: string, parts: string];
/**
 * Each drawing in its frame: as wide as every drawing, and a little taller than the tallest, which sits centred in
 * it. Each drawing's seed follows from `firstSeed`, so the same strokes come out on every request.
 */
const HEIGHT = 114;
export function drawFigures<Name extends string>(drawings: Record<Name, Draw>, firstSeed: number) {
  return Object.fromEntries(
    Object.entries<Draw>(drawings).map(([name, draw], index): [string, Figure] => {
      const p = pencil(firstSeed + index);
      const parts = draw(p)
        .map((part) =>
          Array.isArray(part) ? `<path class="${part[0]}" d="${part[1].join("")}" pathLength="1"/>` : String(part),
        )
        .join("");
      return [name, [`<svg viewBox="0 ${p.top(HEIGHT)} 200 ${HEIGHT}" aria-hidden="true">`, parts]];
    }),
  ) as Record<Name, Figure>;
}

export const HELP_FIGURES = drawFigures(DRAWINGS, 7);

export interface Step {
  figure: Figure;
  title: string;
  text: string;
}
/** The steps titled `${keyPrefix}.N.title` and worded `${keyPrefix}.N`, one for each figure. */
export const keyedSteps = (t: Translator, keyPrefix: string, figures: Record<string, Figure>): Step[] =>
  Object.values(figures).map((figure, index) => ({
    figure,
    title: t.t(`${keyPrefix}.${index + 1}.title`),
    text: t.t(`${keyPrefix}.${index + 1}`),
  }));

/**
 * An ordered list of steps, each with its drawing. The page script turns it into a stepper (lib/site/stepper.ts), one
 * step at a time, with the controls and the "Step {step} of {total}" label kept in the template that follows the
 * list; without the script the list reads whole. A page's first list (`leads`) has the id its script starts, and in
 * its first figure the seal every figure of the page draws with <use>.
 */
export function stepList(t: Translator, steps: readonly Step[], leads = false): SafeHtml {
  return html`<ol class="help-steps" ${leads ? raw(` id="simply-steps"`) : ""}>
      ${steps.map(
        ({ figure: [open, parts], title, text }, index) =>
          html`<li>
            ${raw(`${open}${leads && !index ? SEAL : ""}${parts}</svg>`)}
            <p><strong>${title}</strong> ${text}</p>
          </li>`,
      )}
    </ol>
    <template>
      <div class="help-stepper">
        <button type="button" class="secondary" data-move="-1">${icon("arrowLeft")} ${t.t("explore.previous")}</button>
        <span class="help-dots" aria-hidden="true"></span>
        <button type="button" class="secondary" data-move="1">${t.t("explore.next")} ${icon("arrowRight")}</button>
      </div>
      <p class="visually-hidden" aria-live="polite"></p>
      <span class="muted">${t.t("sign.stepOf")}</span>
    </template>`;
}
