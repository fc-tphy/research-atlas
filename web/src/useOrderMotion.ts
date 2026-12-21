import { useLayoutEffect, useRef } from "react";

// Snapshot only on a confirmed drop. Waiting for the new item list also
// handles folders and reading tabs whose order comes back from the server.
export function useOrderMotion(items: unknown[], axis: "x" | "y") {
  const pending = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    pending.current?.();
    pending.current = undefined;
  }, [items]);
  return (list: HTMLElement, moved: string) => {
    if (!list || window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return;
    const rows = () =>
      list.querySelectorAll<HTMLElement>(
        axis === "x"
          ? ".rs-tab, .read-tab, .atlas-group"
          : ".tree-row, .pc-folder",
      );
    const key = (row: HTMLElement) =>
      axis === "x" ? row.dataset.tab || row.dataset.group : row.dataset.node;
    const start = performance.now();
    // A translated row can cover the next drag's source or change its drop
    // edge mid-gesture. Keep folder hit areas fixed and mark the landing row.
    if (axis === "y") {
      pending.current = () => {
        if (!list.isConnected || performance.now() - start > 1500) return;
        const landed = Array.from(rows()).find((row) => key(row) === moved);
        landed?.animate(
          [
            { boxShadow: "inset 3px 0 var(--green)" },
            { boxShadow: "inset 0 0 transparent" },
          ],
          { duration: 300, easing: "ease-out" },
        );
      };
      return;
    }
    const positions = new Map<string, number>();
    const view = list.getBoundingClientRect();
    for (const row of rows()) {
      const box = row.getBoundingClientRect();
      if (
        box.right >= view.left &&
        box.left <= view.right &&
        box.bottom >= view.top &&
        box.top <= view.bottom
      )
        positions.set(key(row), box[axis]);
    }
    pending.current = () => {
      if (!list.isConnected || performance.now() - start > 1500) return;
      for (const row of rows()) {
        const from = positions.get(key(row));
        if (from == null || key(row) === moved) continue;
        const box = row.getBoundingClientRect();
        const distance = from - box[axis];
        if (Math.abs(distance) < 1 || Math.abs(distance) > 190) continue;
        const shift = distance + "px 0";
        row.animate([{ translate: shift }, { translate: "0 0" }], {
          duration: 140,
          easing: "ease-out",
        });
      }
    };
  };
}
