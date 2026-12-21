import type { CSSProperties } from "react";

// Depth starts at the first visible row, including a project root or scheme.
// Leave room for the name in narrow sidebars with several levels expanded.
export function treeIndent(depth: number) {
  return 16 * Math.min(depth, 4) + 8 * Math.min(Math.max(depth - 4, 0), 3);
}

// Rows are flat siblings so screen-reader navigation and drag targets stay
// independent. Continue the guide for each ancestor behind its visible children.
const ancestorLines = Array.from({ length: 8 }, (_, depth) =>
  Array.from({ length: depth - 1 }, (_, index) =>
    (treeIndent(index + 1) - treeIndent(depth)) + "px 0 var(--tree-ancestor)",
  ).join(", ") || "none",
);

export function treeLevel(depth: number, inset = 0, extra = 0) {
  const indent = treeIndent(depth) + inset;
  return {
    "data-tree-depth": depth,
    style: {
      "--tree-indent": `min(${indent}px, var(--tree-max-indent, ${indent}px))`,
      "--tree-trunks": ancestorLines[Math.min(depth, ancestorLines.length - 1)],
      paddingInlineStart: `calc(var(--tree-indent) + ${extra}px)`,
    } as CSSProperties,
  };
}
