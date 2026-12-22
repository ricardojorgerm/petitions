// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A QR code's dark modules as ONE outline: the boundary between dark and light traced into closed loops (holes run the
 * other way, so either fill rule works), with no seams at any zoom and far fewer points than one square per module.
 */
export function qrOutlinePath(
  isDark: (row: number, col: number) => boolean,
  modulesPerSide: number,
  offsetInModules: number,
  moduleSize: number,
): string {
  const dark = (row: number, col: number) =>
    row >= 0 && col >= 0 && row < modulesPerSide && col < modulesPerSide && isDark(row, col);
  // Directed edges, clockwise around dark modules, only where the neighbour is light.
  const edges = new Map<string, [number, number][]>();
  const add = (x1: number, y1: number, x2: number, y2: number) => {
    const key = `${x1},${y1}`;
    const list = edges.get(key);
    if (list) list.push([x2, y2]);
    else edges.set(key, [[x2, y2]]);
  };
  for (let row = 0; row < modulesPerSide; row++)
    for (let col = 0; col < modulesPerSide; col++) {
      if (!dark(row, col)) continue;
      if (!dark(row - 1, col)) add(col, row, col + 1, row);
      if (!dark(row, col + 1)) add(col + 1, row, col + 1, row + 1);
      if (!dark(row + 1, col)) add(col + 1, row + 1, col, row + 1);
      if (!dark(row, col - 1)) add(col, row + 1, col, row);
    }
  const scale = (value: number) => (value + offsetInModules) * moduleSize;
  let path = "";
  for (const [start, list] of edges) {
    while (list.length) {
      const [sx, sy] = start.split(",").map(Number) as [number, number];
      const points: [number, number][] = [[sx, sy]];
      let [x, y] = list.pop()!;
      while (!(x === sx && y === sy)) {
        points.push([x, y]);
        const next = edges.get(`${x},${y}`)!;
        [x, y] = next.pop()!;
      }
      // Keep only the corners.
      const corners = points.filter((point, i) => {
        const before = points[(i + points.length - 1) % points.length]!;
        const after = points[(i + 1) % points.length]!;
        return !(
          (before[0] === point[0] && point[0] === after[0]) ||
          (before[1] === point[1] && point[1] === after[1])
        );
      });
      path += `M${scale(corners[0]![0])} ${scale(corners[0]![1])}`;
      for (let i = 1; i < corners.length; i++) {
        const [cx, cy] = corners[i]!;
        path += corners[i - 1]![0] === cx ? `V${scale(cy)}` : `H${scale(cx)}`;
      }
      path += "Z";
    }
  }
  return path;
}
