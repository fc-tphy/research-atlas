import { canStartDrag } from "./primaryDrag";
import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Minus, PanelsTopLeft } from "lucide-react";
import { t } from "./locale";
import "./floating-window.css";

// Reorder only mounted, visible windows. Menus and tooltips still sit above them.
const stack: HTMLElement[] = [];
function raise(node: HTMLElement | null) {
  if (!node || node.hidden || stack.at(-1) === node) return;
  const old = stack.indexOf(node);
  if (old >= 0) stack.splice(old, 1);
  stack.push(node);
  stack.forEach((el, i) => (el.style.zIndex = String(1000 + i)));
}

function position(node: HTMLElement, x: number, y: number) {
  const { width, height } = node.getBoundingClientRect();
  const clamp = (n: number, max: number) => Math.max(8, Math.min(n, max - 8));
  node.style.setProperty("--window-x", clamp(x, innerWidth - width) + "px");
  node.style.setProperty("--window-y", clamp(y, innerHeight - height) + "px");
  node.dataset.moved = "true";
}

/** Keep drafts, scroll position and in-flight requests mounted while minimized. */
export function useFloatingWindow<T extends HTMLElement>(
  ref: React.RefObject<T>,
  title: string,
  close: () => void,
  open = true,
) {
  const [minimized, minimize] = useState(false);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const last = useRef<HTMLElement | null>(null);
  const restore = React.useCallback(() => minimize(false), []);
  const dismiss = useRef(close);
  dismiss.current = close;
  useLayoutEffect(() => {
    if (!open) {
      minimize(false);
      return;
    }
    const node = ref.current;
    if (!node) return;
    return () => {
      last.current = null;
      delete node.dataset.moved;
      node.style.removeProperty("--window-x");
      node.style.removeProperty("--window-y");
    };
  }, [open, ref]);
  useLayoutEffect(() => {
    if (!open || minimized) return;
    const node = ref.current;
    if (!node) return;
    raise(node);
    function fit() {
      if (!node.getClientRects().length) return;
      const r = node.getBoundingClientRect();
      if (
        node.dataset.moved ||
        r.right > innerWidth ||
        r.bottom > innerHeight ||
        r.left < 0 ||
        r.top < 0
      )
        position(node, r.left, r.top);
    }
    if (node.dataset.moved) fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    // Focus may fall back to the document after a button is replaced on load.
    function escape(e: KeyboardEvent) {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        e.isComposing ||
        e.target !== document.body ||
        stack.at(-1) !== node
      )
        return;
      e.preventDefault();
      e.stopImmediatePropagation();
      dismiss.current();
    }
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", fit);
    const previous = document.activeElement;
    if (!node.contains(previous)) {
      const target = node.contains(last.current)
        ? last.current
        : node.querySelector<HTMLElement>(
            "[data-initial-focus], [aria-selected=true]",
          ) || node;
      target.focus({ preventScroll: true });
    }
    return () => {
      drag.current = null;
      observer.disconnect();
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", fit);
      const index = stack.indexOf(node);
      if (index >= 0) stack.splice(index, 1);
      if (
        node.contains(document.activeElement) &&
        previous instanceof HTMLElement &&
        previous.isConnected
      )
        previous.focus({ preventScroll: true });
    };
  }, [open, minimized, ref]);

  const frame = {
    ref,
    tabIndex: -1,
    "data-atlas-window": "",
    hidden: minimized || undefined,
    onPointerDownCapture: () => raise(ref.current),
    onFocusCapture: (e: React.FocusEvent) => {
      raise(ref.current);
      if (
        e.target instanceof HTMLElement &&
        !e.target.closest("[data-window-handle]")
      )
        last.current = e.target;
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      e.stopPropagation();
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !e.nativeEvent.isComposing
      ) {
        e.preventDefault();
        close();
      }
    },
  };
  const handle = {
    "data-window-handle": "",
    tabIndex: 0,
    title: t("移动浮窗"),
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (
        !canStartDrag(e) ||
        (e.target as Element).closest(
          "button,a,input,select,textarea,label,summary,[contenteditable]",
        )
      )
        return;
      const r = ref.current.getBoundingClientRect();
      drag.current = {
        id: e.pointerId,
        dx: e.clientX - r.left,
        dy: e.clientY - r.top,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const d = drag.current;
      if (d?.id === e.pointerId)
        position(ref.current, e.clientX - d.dx, e.clientY - d.dy);
    },
    onLostPointerCapture: () => {
      drag.current = null;
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      const delta = {
        ArrowLeft: [-16, 0],
        ArrowRight: [16, 0],
        ArrowUp: [0, -16],
        ArrowDown: [0, 16],
      }[e.key];
      if (!delta) return;
      e.preventDefault();
      const r = ref.current.getBoundingClientRect();
      position(ref.current, r.left + delta[0], r.top + delta[1]);
    },
  };
  const button = (
    <>
      <button
        type="button"
        className="window-minimize"
        title={t("收起浮窗")}
        aria-label={t("收起浮窗")}
        onClick={() => minimize(true)}
      >
        <Minus size={15} />
      </button>
      {open &&
        minimized &&
        createPortal(
          <button
            type="button"
            title={title}
            aria-label={t("展开浮窗") + " · " + title}
            onClick={restore}
          >
            <PanelsTopLeft size={14} />
            <span>{title}</span>
          </button>,
          document.getElementById("atlas-window-shelf") || document.body,
        )}
    </>
  );
  return { frame, handle, button, minimized, restore };
}
