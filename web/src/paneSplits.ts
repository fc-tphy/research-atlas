// Leaves are stable pane IDs. Keeping the tree separate from tab history lets
// one document appear in more than one pane without coupling their positions.
export type Axis = "x" | "y";
export type SplitTree = string | Split;
export type Split = {
  axis: Axis;
  ratio: number;
  first: SplitTree;
  second: SplitTree;
};

export const dividerSize = 6;
// The scrollable canvas needs some spare room beyond the drag stops. Using
// its preferred size as a hard stop would lock both panes in short windows.
export const paneMinimum = { width: 140, height: 100 };
export const panePreferred = { width: 190, height: 160 };

// Only restore a complete partition in exactly the order of the surviving panes.
export function restoreSplits(raw: unknown, ids: string[]): Split | undefined {
  if (!raw || ids.length < 2) return;
  let leaves = 0,
    branches = 0;
  function valid(tree: unknown): boolean {
    if (typeof tree === "string") return tree === ids[leaves++];
    if (!tree || typeof tree !== "object" || ++branches >= ids.length)
      return false;
    const part = tree as Split;
    return (
      (part.axis === "x" || part.axis === "y") &&
      Number.isFinite(part.ratio) &&
      part.ratio > 0 &&
      part.ratio < 1 &&
      valid(part.first) &&
      valid(part.second)
    );
  }
  if (valid(raw) && leaves === ids.length) return raw as Split;
}

export function parentSplit(tree: SplitTree, id: string): Split | undefined {
  if (typeof tree === "string") return;
  if (tree.first === id || tree.second === id) return tree;
  return parentSplit(tree.first, id) || parentSplit(tree.second, id);
}

export function replaceSplit(
  tree: SplitTree,
  target: SplitTree,
  next: SplitTree,
): SplitTree {
  if (tree === target) return next;
  if (typeof tree === "string") return tree;
  const first = replaceSplit(tree.first, target, next);
  const second = replaceSplit(tree.second, target, next);
  return first === tree.first && second === tree.second
    ? tree
    : { ...tree, first, second };
}

// When the first local split is requested, preserve the current row breaks
// and actual divider positions, including manually resized or wrapped rows.
export function captureSplits(root: HTMLElement, ids: string[]): SplitTree {
  const rects = new Map(
    Array.from(
      root.querySelectorAll<HTMLElement>(
        ".workspace-editor-grid > .rs-panes > .split-track, .reading-area > .split-track",
      ),
      (el) => [el.dataset.track, el.getBoundingClientRect()] as const,
    ),
  );
  const rows: {
    top: number;
    height: number;
    cells: { tree: SplitTree; size: number }[];
  }[] = [];
  for (const id of ids) {
    const box = rects.get(id);
    const top = box?.top ?? 0;
    if (!rows.length || Math.abs(rows.at(-1).top - top) > 1)
      rows.push({ top, height: box?.height || 1, cells: [] });
    rows.at(-1).cells.push({ tree: id, size: box?.width || 1 });
  }
  function combine(axis: Axis, items: { tree: SplitTree; size: number }[]) {
    let { tree, size } = items.at(-1);
    for (let i = items.length - 2; i >= 0; i--) {
      const item = items[i];
      size += item.size;
      tree = { axis, first: item.tree, second: tree, ratio: item.size / size };
      size += dividerSize;
    }
    return tree;
  }
  return combine(
    "y",
    rows.map((row) => ({ tree: combine("x", row.cells), size: row.height })),
  );
}

type Size = { width: number; height: number };
type Box = Size & { left: number; top: number };
// Scroll the split container only, never the document inside it. During a
// drag, use the identical offset for the preview without scrolling the UI.
export function visibleOffset(area: HTMLElement, box: Box) {
  const nearest = (
    start: number,
    size: number,
    offset: number,
    length: number,
  ) => size > length
    ? Math.max(start, Math.min(offset, start + size - length))
    : Math.min(start, Math.max(offset, start + size - length));
  return {
    left: nearest(box.left, box.width, area.scrollLeft, area.clientWidth),
    top: nearest(box.top, box.height, area.scrollTop, area.clientHeight),
  };
}

export type Divider = {
  node: Split;
  box: Box;
  start: number;
  sum: number;
  min: number;
  max: number;
};

// Flatten the geometry, not the React tree. Splitting, rotating or closing a
// neighbour must never remount a CodeMirror editor or reload a PDF.
export function splitGeometry(tree: SplitTree, width: number, height: number) {
  const minimum = new Map<SplitTree, Size>();
  const boxes = new Map<string, Box>();
  const dividers = new Map<string, Divider>();
  function measure(item: SplitTree, leaf: Size): Size {
    let size = leaf;
    if (typeof item !== "string") {
      const a = measure(item.first, leaf);
      const b = measure(item.second, leaf);
      size =
        item.axis === "x"
          ? {
              width: a.width + b.width + dividerSize,
              height: Math.max(a.height, b.height),
            }
          : {
              width: Math.max(a.width, b.width),
              height: a.height + b.height + dividerSize,
            };
    }
    if (leaf === paneMinimum) minimum.set(item, size);
    return size;
  }
  function place(item: SplitTree, box: Box): string {
    if (typeof item === "string") {
      boxes.set(item, box);
      return item;
    }
    const size = item.axis === "x" ? "width" : "height";
    const offset = item.axis === "x" ? "left" : "top";
    const sum = box[size] - dividerSize;
    const min = minimum.get(item.first)[size];
    const max = sum - minimum.get(item.second)[size];
    const start = Math.max(min, Math.min(max, Math.round(sum * item.ratio)));
    const edge = box[offset] + start;
    const first = place(item.first, { ...box, [size]: start });
    const second = place(item.second, {
      ...box,
      [size]: sum - start,
      [offset]: edge + dividerSize,
    });
    dividers.set(second, {
      node: item,
      start,
      sum,
      min,
      max,
      box: { ...box, [size]: dividerSize, [offset]: edge },
    });
    return first;
  }
  const min = measure(tree, panePreferred);
  measure(tree, paneMinimum);
  place(tree, {
    left: 0,
    top: 0,
    width: Math.max(width, min.width),
    height: Math.max(height, min.height),
  });
  return { boxes, dividers };
}
