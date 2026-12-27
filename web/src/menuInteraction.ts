// Keep focus in the active level. A submenu or a hidden group has its own order.
export function menuItems(menu: HTMLElement) {
  const level = menu.matches('[role="menu"]') ? '[role="menu"]' : 'details,[role="menu"],[role="dialog"]';
  return Array.from(
    menu.querySelectorAll<HTMLButtonElement>("button:enabled"),
  ).filter(
    (item) =>
      item.closest(level) === menu &&
      item.getAttribute("aria-disabled") !== "true" &&
      item.getClientRects().length > 0 &&
      getComputedStyle(item).visibility !== "hidden",
  );
}

export function moveInMenu(menu: HTMLElement, e: KeyboardEvent) {
  if (
    e.defaultPrevented ||
    e.isComposing ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    !["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)
  )
    return;
  const target = e.target as HTMLElement;
  if (target.isContentEditable || target.closest("input,textarea,select"))
    return;
  const buttons = menuItems(menu);
  if (!buttons.length) return;
  e.preventDefault();
  e.stopPropagation();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const last = buttons.length - 1;
  const next =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? last
        : e.key === "ArrowUp"
          ? index <= 0
            ? last
            : index - 1
          : (index + 1) % buttons.length;
  buttons[next].focus();
}

function trackPlacement(node: HTMLElement, position: () => void) {
  position();
  const observer = new ResizeObserver(position);
  observer.observe(node);
  window.addEventListener("resize", position);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", position);
  };
}

// Keyboard invocations can have no pointer coordinates.
export function placeMenu(
  node: HTMLElement,
  x: number,
  y: number,
  origin?: HTMLElement,
) {
  const position = () => {
    const rect = !x && !y ? origin?.getBoundingClientRect() : undefined;
    node.style.left =
      Math.max(
        6,
        Math.min(rect?.left ?? x, innerWidth - node.offsetWidth - 6),
      ) + "px";
    node.style.top =
      Math.max(
        6,
        Math.min(rect?.bottom ?? y, innerHeight - node.offsetHeight - 6),
      ) + "px";
  };
  return trackPlacement(node, position);
}

export function placeSubmenu(node: HTMLElement, fallback: DOMRect) {
  const parent = node.parentElement!;
  const anchor = parent.querySelector<HTMLElement>(":scope > [aria-expanded=true]");
  const position = () => {
    const rect = anchor?.getBoundingClientRect() ?? fallback;
    const width = node.offsetWidth;
    const x = rect.right + width + 6 <= innerWidth
      ? rect.right - 2
      : rect.left - width + 2;
    node.style.left = Math.max(6, Math.min(x, innerWidth - width - 6)) + "px";
    node.style.top =
      Math.max(6, Math.min(rect.top - 4, innerHeight - node.offsetHeight - 6)) + "px";
  };
  const release = trackPlacement(node, position);
  parent.addEventListener("scroll", position);
  return () => {
    release();
    parent.removeEventListener("scroll", position);
  };
}
