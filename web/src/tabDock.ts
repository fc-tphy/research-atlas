import {
  parentSplit,
  replaceSplit,
  type Split,
  type SplitTree,
} from "./paneSplits";

export type Edge = "top" | "bottom" | "left" | "right" | "center";
export type Side = Exclude<Edge, "center">;
export type DockPlan = {
  tree: SplitTree;
  active: string;
  action: "focus" | "swap" | "move" | "split";
};

export function leafOrder(tree: SplitTree): string[] {
  return typeof tree === "string"
    ? [tree]
    : [...leafOrder(tree.first), ...leafOrder(tree.second)];
}

export function withoutPane(tree: SplitTree, id: string) {
  const parent = parentSplit(tree, id);
  if (!parent) return tree;
  return replaceSplit(
    tree,
    parent,
    parent.first === id ? parent.second : parent.first,
  );
}

// The preview and the drop use the very same tree. IDs belong to views,
// so moving a view keeps its cursor, history, zoom and scroll position.
export function planDock(
  tree: SplitTree,
  source: string | undefined,
  target: string | null,
  edge: Edge,
  fresh: string,
): DockPlan | undefined {
  if (edge === "center") {
    if (target === null) return;
    if (!source) return { tree, active: target, action: "focus" };
    if (source === target) return;
    const temp = replaceSplit(tree, target, fresh);
    return {
      tree: replaceSplit(replaceSplit(temp, source, target), fresh, source),
      active: source,
      action: "swap",
    };
  }
  const axis = edge === "left" || edge === "right" ? "x" : "y";
  const before = edge === "left" || edge === "top";
  const parent = source && parentSplit(tree, source);
  const active = parent ? source : fresh;
  const insert = (other: SplitTree, ratio = 0.5) =>
    ({
      axis,
      ratio,
      first: before ? active : other,
      second: before ? other : active,
    }) as const;
  // The perimeter belongs to the whole workspace, even above a divider.
  // Detach the moving view before wrapping all the remaining panes.
  if (target === null) {
    if (typeof tree === "string") return;
    const sameAxis = parent === tree && tree.axis === axis;
    if (sameAxis && (tree.first === source) === before) return;
    return {
      tree: insert(
        parent ? withoutPane(tree, source) : tree,
        sameAxis ? 1 - tree.ratio : 0.5,
      ),
      active,
      action: parent ? "move" : "split",
    };
  }
  // Dragging over the source itself adjusts its nearest divider. A lone
  // pane can instead be split to compare two positions in one document.
  if (
    parent &&
    (source === target || parent.first === target || parent.second === target)
  ) {
    const wasFirst = parent.first === source;
    if (source === target && parent.axis === axis && wasFirst === before)
      return;
    const other = wasFirst ? parent.second : parent.first;
    const ratio =
      parent.axis !== axis
        ? 0.5
        : wasFirst === before
          ? parent.ratio
          : 1 - parent.ratio;
    return {
      tree: replaceSplit(tree, parent, insert(other, ratio)),
      active,
      action: "move",
    };
  }
  const base = parent ? withoutPane(tree, source) : tree;
  return {
    tree: replaceSplit(base, target, insert(target)),
    active,
    action: parent ? "move" : "split",
  };
}

// A divider is identified by the first leaf on its far side, as in
// splitGeometry. Inserting here makes a third pane without halving just
// one neighbour. Keep the ratio between the two original sides.
export function planBetween(
  tree: SplitTree,
  source: string | undefined,
  next: string,
  fresh: string,
): DockPlan | undefined {
  function find(part: SplitTree): Split | undefined {
    if (typeof part === "string") return;
    let start = part.second;
    while (typeof start !== "string") start = start.first;
    if (start === next) return part;
    return find(part.first) || find(part.second);
  }
  const split = find(tree);
  if (!split || split.first === source || split.second === source) return;
  const { axis, ratio, first, second } = split;
  function count(part: SplitTree): number {
    return typeof part === "string" || part.axis !== axis
      ? 1
      : count(part.first) + count(part.second);
  }
  const n = count(split);
  const inserted = replaceSplit(tree, split, {
    axis,
    ratio: (ratio * n) / (n + 1),
    first,
    second: {
      axis,
      ratio: 1 / (1 + (1 - ratio) * n),
      first: fresh,
      second,
    },
  });
  return source
    ? {
        tree: replaceSplit(withoutPane(inserted, source), fresh, source),
        active: source,
        action: "move",
      }
    : { tree: inserted, active: fresh, action: "split" };
}

// A narrow perimeter leaves the inner edges of small panes accessible.
// Widen the landing zone under the four visible handles.
export function workspaceEdge(
  x: number,
  y: number,
  box: DOMRect,
): Side | undefined {
  const dx = Math.min(x - box.left, box.right - x);
  const dy = Math.min(y - box.top, box.bottom - y);
  if (dx < 0 || dy < 0) return;
  const column = dx < dy;
  const span = column ? box.width : box.height;
  const nearHandle = column
    ? Math.abs(y - box.top - box.height / 2) <= 52
    : Math.abs(x - box.left - box.width / 2) <= 52;
  if (Math.min(dx, dy) > (nearHandle ? 36 : Math.min(20, span * 0.08))) return;
  if (column) return x < box.left + box.width / 2 ? "left" : "right";
  return y < box.top + box.height / 2 ? "top" : "bottom";
}

export function dockEdge(x: number, y: number, box: DOMRect): Edge {
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const dx = Math.min(fx, 1 - fx);
  const dy = Math.min(fy, 1 - fy);
  if (Math.min(dx, dy) > 0.32) return "center";
  if (dx < dy) return fx < 0.5 ? "left" : "right";
  return fy < 0.5 ? "top" : "bottom";
}
