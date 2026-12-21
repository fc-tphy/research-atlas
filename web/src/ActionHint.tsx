import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./action-hint.css";

// Controls with a native title or a folder-name preview already have their own hint.
export function ActionHint() {
  const [shown, show] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let target: HTMLElement | null = null,
      timer: number;
    const hide = () => {
      clearTimeout(timer);
      if (target) show(null);
      target = null;
    };
    function consider(event: PointerEvent | FocusEvent) {
      if (
        event instanceof PointerEvent &&
        (event.pointerType === "touch" || event.buttons)
      )
        return hide();
      const el =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(
              'button,[role="button"],select,[role="separator"]',
            )
          : null;
      if (target === el) return;
      hide();
      if (
        !el ||
        el.hasAttribute("title") ||
        el.closest("[data-name-row],[data-folder-label],.cm-editor,[title]") ||
        el.querySelector("[data-folder-label]") ||
        !(el.getAttribute("aria-description") || el.getAttribute("aria-label"))
      )
        return;
      if (event.type === "focusin" && !el.matches(":focus-visible")) return;
      target = el;
      timer = window.setTimeout(() => {
        if (
          el.isConnected &&
          (el.matches(":hover") || el.matches(":focus-visible"))
        )
          show(el);
      }, 420);
    }
    const cancel = [
      "scroll",
      "pointerdown",
      "keydown",
      "focusout",
      "blur",
      "resize",
    ];
    document.addEventListener("pointerover", consider, true);
    document.addEventListener("focusin", consider, true);
    document.documentElement.addEventListener("pointerleave", hide);
    cancel.forEach((name) => window.addEventListener(name, hide, true));
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerover", consider, true);
      document.removeEventListener("focusin", consider, true);
      document.documentElement.removeEventListener("pointerleave", hide);
      cancel.forEach((name) => window.removeEventListener(name, hide, true));
    };
  }, []);
  useLayoutEffect(() => {
    if (!shown || !popup.current) return;
    const box = shown.getBoundingClientRect(),
      hint = popup.current;
    const x = Math.max(
      6,
      Math.min(
        innerWidth - hint.offsetWidth - 6,
        box.left + (box.width - hint.offsetWidth) / 2,
      ),
    );
    const y =
      box.bottom + hint.offsetHeight + 12 < innerHeight
        ? box.bottom + 6
        : Math.max(6, box.top - hint.offsetHeight - 6);
    hint.style.left = Math.round(x) + "px";
    hint.style.top = Math.round(y) + "px";
  }, [shown]);
  return shown
    ? createPortal(
        <div ref={popup} className="atlas-action-hint" role="tooltip">
          {shown.getAttribute("aria-description") ||
            shown.getAttribute("aria-label")}
        </div>,
        shown.closest("dialog[open]") || document.body,
      )
    : null;
}
