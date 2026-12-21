import { parentSplit, replaceSplit, type SplitTree } from "./paneSplits";

export type Edge = "top" | "bottom" | "left" | "right" | "center";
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
  target: string,
  edge: Edge,
  fresh: string,
): DockPlan | undefined {
  if (edge === "center") {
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

export function dockEdge(x: number, y: number, box: DOMRect): Edge {
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const dx = Math.min(fx, 1 - fx);
  const dy = Math.min(fy, 1 - fy);
  if (Math.min(dx, dy) > 0.32) return "center";
  if (dx < dy) return fx < 0.5 ? "left" : "right";
  return fy < 0.5 ? "top" : "bottom";
}
