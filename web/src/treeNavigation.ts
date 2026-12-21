import type { KeyboardEvent } from "react";

// Project file trees render just the visible rows, in reading order.
export function navigateTree(event: KeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    ![
      "Home",
      "End",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
    ].includes(event.key)
  )
    return;
  const row = (event.target as Element).closest<HTMLElement>(
    '[role="treeitem"]',
  );
  if (!row) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'),
  );
  const i = rows.indexOf(row);
  if (i < 0) return;
  const level = (r: HTMLElement) => Number(r.getAttribute("aria-level"));
  const depth = level(row);
  const expanded = row.getAttribute("aria-expanded");
  let next: HTMLElement | undefined;
  switch (event.key) {
    case "Home":
      next = rows[0];
      break;
    case "End":
      next = rows.at(-1);
      break;
    case "ArrowUp":
      next = rows[i - 1];
      break;
    case "ArrowDown":
      next = rows[i + 1];
      break;
    case "ArrowLeft":
      if (expanded === "true")
        row.querySelector<HTMLElement>("[data-disclosure]")?.click();
      else if (depth > 1) {
        for (let j = i - 1; j >= 0; j--)
          if (level(rows[j]) < depth) {
            next = rows[j];
            break;
          }
      }
      break;
    case "ArrowRight":
      if (expanded === "false")
        row.querySelector<HTMLElement>("[data-disclosure]")?.click();
      else if (rows[i + 1] && level(rows[i + 1]) > depth) next = rows[i + 1];
      break;
  }
  if (next) {
    const label = next.querySelector<HTMLElement>("[data-tree-name]") || next;
    label.focus({ preventScroll: true });
    label.click();
    next.scrollIntoView({ block: "nearest" });
  }
  event.preventDefault();
  event.stopPropagation();
}
