import type { DragEvent } from "react";
import "./drag-feedback.css";

// Preserve the native payload for file editors and other drop targets, but
// keep the drag image small enough to see a folder's insertion line.
export function treeDragImage(e: DragEvent, title: string, count = 1) {
  const row = e.currentTarget as HTMLElement;
  const chip = document.createElement("div");
  chip.className = "atlas-tab-ghost atlas-tree-ghost";
  chip.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.textContent = title;
  chip.append(name);
  if (count > 1) {
    const extra = document.createElement("strong");
    extra.textContent = "+" + (count - 1);
    chip.append(extra);
  }
  document.body.append(chip);
  e.dataTransfer.setDragImage(chip, -10, -10);
  requestAnimationFrame(() => chip.remove());
  row.dataset.treeMoving = "true";
  const scope = new AbortController();
  const clear = () => {
    delete row.dataset.treeMoving;
    scope.abort();
    chip.remove();
  };
  const opts = { capture: true, signal: scope.signal };
  row.addEventListener("dragend", clear, opts);
  window.addEventListener("drop", clear, opts);
  window.addEventListener("pointerdown", clear, opts);
  window.addEventListener("blur", clear, { signal: scope.signal });
}
