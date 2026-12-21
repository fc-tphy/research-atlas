import { useFloatingWindow } from "./FloatingWindow";
import React, { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { t } from "./locale";
import "./nearby.css";

const TitleContext = React.createContext<{
  floating: ReturnType<typeof useFloatingWindow>;
  close: () => void;
} | null>(null);

export function NearbyTitle({
  children,
  className = "",
  closeLabel = t("关闭"),
}: {
  children: React.ReactNode;
  className?: string;
  closeLabel?: string;
}) {
  const { floating, close } = React.useContext(TitleContext)!;
  return (
    <header className={"nearby-title " + className} {...floating.handle}>
      {children}
      {floating.button}
      <button
        type="button"
        title={closeLabel}
        aria-label={closeLabel}
        onClick={close}
      >
        <X size={15} />
      </button>
    </header>
  );
}

type Anchor = { button: HTMLElement; rect: DOMRect; pointer?: boolean };

export function atButton(
  button: HTMLElement,
  point?: React.MouseEvent,
): Anchor {
  return point
    ? { button, rect: new DOMRect(point.clientX, point.clientY), pointer: true }
    : { button, rect: button.getBoundingClientRect() };
}

/** Keep local controls in their original theme and outside clipping/scroll containers. */
export function Nearby({
  anchor,
  close,
  label,
  children,
  className = "",
  menu = false,
  floating: movable = false,
  preferAbove = false,
  id,
}: {
  anchor: ReturnType<typeof atButton>;
  close: () => void;
  label: string;
  children: React.ReactNode;
  className?: string;
  menu?: boolean;
  floating?: boolean;
  preferAbove?: boolean;
  id?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const floating = useFloatingWindow(ref, label, close, movable);
  const dismiss = useRef(close);
  dismiss.current = close;
  useLayoutEffect(() => {
    const node = ref.current;
    const { button, rect } = anchor;
    if (!movable) node.showPopover?.();
    function position() {
      if (node.hidden || node.dataset.moved) return;
      const target =
        !anchor.pointer && button.getClientRects().length
          ? button.getBoundingClientRect()
          : rect;
      const top = target.top - 14;
      const bottom = innerHeight - target.bottom - 14;
      const above =
        (preferAbove && top >= 140) ||
        (top > bottom && bottom < Math.min(340, node.scrollHeight));
      const room = Math.min(
        innerHeight - 16,
        Math.max(140, above ? top : bottom),
      );
      node.style.maxHeight = Math.min(room, innerHeight * 0.8) + "px";
      node.style.left =
        Math.max(8, Math.min(target.left, innerWidth - node.offsetWidth - 8)) +
        "px";
      node.style.top =
        Math.max(
          8,
          Math.min(
            above ? target.top - node.offsetHeight - 6 : target.bottom + 6,
            innerHeight - node.offsetHeight - 8,
          ),
        ) + "px";
    }
    function outside(e: Event) {
      if (
        !node.contains(e.target as Node) &&
        (anchor.pointer || !button.contains(e.target as Node))
      )
        dismiss.current();
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        dismiss.current();
        button.focus({ preventScroll: true });
      } else if (
        menu &&
        ["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)
      ) {
        e.preventDefault();
        const items = [
          ...node.querySelectorAll<HTMLButtonElement>("button:enabled"),
        ];
        const index = items.findIndex(
          (item) => item === document.activeElement,
        );
        const next =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : index + (e.key === "ArrowUp" ? -1 : 1);
        items[(next + items.length) % items.length]?.focus();
      }
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(node);
    observer.observe(button);
    window.addEventListener("resize", position);
    if (!movable) {
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("focusin", outside, true);
      document.addEventListener("keydown", key, true);
      const focus = node.querySelector<HTMLElement>(
        menu ? '[aria-checked="true"]' : "[data-initial-focus]",
      );
      (focus || node).focus({ preventScroll: true });
      if (menu && focus)
        node.scrollTop = focus.offsetTop - node.clientHeight / 2;
    }
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", key, true);
      if (!movable) node.hidePopover?.();
    };
  }, [anchor, menu, movable, preferAbove]);
  const content = (
    <div
      {...(movable
        ? floating.frame
        : { ref, popover: "manual" as const, tabIndex: -1 })}
      id={id}
      role={menu ? "menu" : "dialog"}
      aria-label={label}
      className={"atlas-nearby " + className}
    >
      {movable ? (
        <TitleContext.Provider value={{ floating, close }}>
          {children}
        </TitleContext.Provider>
      ) : (
        children
      )}
    </div>
  );
  return movable ? createPortal(content, document.body) : content;
}
