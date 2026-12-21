export const defaultColumns = ["title", "author", "year"];

// Logical pixels at 100% interface size: minimum and preferred width.
export const sizes: Record<string, [number, number]> = {
  title: [56, 300],
  author: [44, 156],
  year: [36, 60],
  format: [32, 44],
  journal: [44, 140],
  analysis: [44, 110],
};
type Widths = Record<string, number>;
type Layout = {
  cols: string[];
  widths: Widths;
  budget: number;
  stacked: boolean;
};

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function fitColumns(
  shown: string[],
  saved: Widths,
  budget: number,
): Layout {
  let cols = [...shown];
  const widths: Widths = Object.fromEntries(cols.map((c) => [c, sizes[c][1]]));
  const remainingForTitle = () =>
    budget - cols.reduce((sum, c) => sum + (c === "title" ? 0 : widths[c]), 0);
  const compact = {
    author: 88,
    year: 46,
    format: 38,
    journal: 88,
    analysis: 80,
  };
  for (const c of [
    "author",
    ...cols.filter((c) => c !== "author" && c !== "title"),
  ]) {
    if (cols.includes(c))
      widths[c] -= Math.min(
        Math.max(0, 200 - remainingForTitle()),
        widths[c] - compact[c],
      );
  }
  for (const c of [...cols].reverse())
    if (
      !defaultColumns.includes(c) &&
      !Number.isFinite(saved[c]) &&
      remainingForTitle() < 200
    )
      cols = cols.filter((k) => k !== c);
  let stacked =
    cols.includes("author") &&
    !Number.isFinite(saved.author) &&
    (budget < 400 || remainingForTitle() < 200);
  if (stacked) cols = cols.filter((c) => c !== "author");
  for (const c of ["format", "year"])
    if (!Number.isFinite(saved[c]) && remainingForTitle() < 200)
      cols = cols.filter((k) => k !== c);
  // Retain manually chosen columns until even their minimum widths no longer fit.
  for (const c of [
    ...cols.filter((c) => !defaultColumns.includes(c)).reverse(),
    "author",
    "year",
  ]) {
    if (cols.reduce((sum, k) => sum + sizes[k][0], 0) <= budget) break;
    if (c === "author" && cols.includes(c)) stacked = true;
    cols = cols.filter((k) => k !== c);
  }
  if (cols.length === 1)
    return { cols, widths: { title: budget }, budget, stacked };
  for (const c of cols) {
    if (Number.isFinite(saved[c]))
      widths[c] = clamp(saved[c], sizes[c][0], budget);
  }
  if (!Number.isFinite(saved.title))
    widths.title = clamp(remainingForTitle(), sizes.title[0], budget);
  const total = cols.reduce((sum, c) => sum + widths[c], 0);
  if (total <= budget) {
    widths[cols.at(-1)!] += budget - total;
  } else {
    // Shrink old or large-window preferences proportionally above each column's minimum.
    const minimum = cols.reduce((sum, c) => sum + sizes[c][0], 0);
    let available = budget - minimum,
      requested = total - minimum;
    for (const c of cols) {
      const extra = widths[c] - sizes[c][0];
      const share = requested ? Math.round((available * extra) / requested) : 0;
      widths[c] = sizes[c][0] + share;
      available -= share;
      requested -= extra;
    }
  }
  return {
    cols,
    widths: Object.fromEntries(cols.map((c) => [c, widths[c]])),
    budget,
    stacked,
  };
}

export function columnRange({ cols, widths, budget }: Layout, c: string) {
  const i = cols.indexOf(c);
  if (i < 0)
    return {
      min: Math.min(sizes[c][0], budget),
      max: budget,
      neighbors: [] as string[],
    };
  // The last column can be edited from View options, using its left neighbor.
  const neighbors =
    i === cols.length - 1 ? cols.slice(0, i).reverse() : cols.slice(i + 1);
  const max =
    widths[c] + neighbors.reduce((sum, k) => sum + widths[k] - sizes[k][0], 0);
  return { min: neighbors.length ? sizes[c][0] : budget, max, neighbors };
}

export function resizeColumn(layout: Layout, c: string, value: number): Widths {
  const { min, max, neighbors } = columnRange(layout, c);
  const next = clamp(Number.isFinite(value) ? value : sizes[c][1], min, max);
  if (!layout.cols.includes(c)) return { [c]: next };
  const widths = { ...layout.widths, [c]: next };
  let delta = next - layout.widths[c];
  if (delta < 0) {
    widths[neighbors[0]] -= delta;
    return widths;
  }
  for (const other of neighbors) {
    if (!delta) break;
    const take = Math.min(delta, widths[other] - sizes[other][0]);
    widths[other] -= take;
    delta -= take;
  }
  return widths;
}
