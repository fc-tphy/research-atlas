import { WorkTitle } from "./ChatText";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import "./folder-name-hint.css";

export function FolderNameHint() {
  const mount = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [label, show] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const tree = mount.current!.parentElement!;
    let pending: HTMLElement | null = null;
    let timer = 0;
    function clear() {
      window.clearTimeout(timer);
      pending = null;
      show(null);
    }
    function nameAt(target: EventTarget | null) {
      if (!(target instanceof Element)) return null;
      const row = target.closest<HTMLElement>(".tree-row, .permission-folder, [data-name-row], [data-folder-label]");
      if (!row || !tree.contains(row) || target.closest(".tree-chevron, .folder-actions, .tab-dismiss, .rs-disclosure")) return null;
      if (row.hasAttribute("data-folder-label")) return row;
      return row.querySelector<HTMLElement>("[data-folder-label]");
    }
    function enter(event: PointerEvent | FocusEvent) {
      if (event instanceof PointerEvent && (event.pointerType === "touch" || event.buttons)) return;
      const next = nameAt(event.target);
      if (next === pending) return;
      clear();
      if (!next || next.scrollWidth <= next.clientWidth) return;
      pending = next;
      timer = window.setTimeout(() => {
        if (next.isConnected && next.scrollWidth > next.clientWidth) show(next);
      }, 420);
    }
    function leave(event: PointerEvent | FocusEvent) {
      if (nameAt(event.relatedTarget) !== pending) clear();
    }
    function key(event: KeyboardEvent) { if (event.key === "Escape") clear(); }
    tree.addEventListener("pointerover", enter);
    tree.addEventListener("pointerout", leave);
    tree.addEventListener("focusin", enter);
    tree.addEventListener("focusout", leave);
    tree.addEventListener("pointerdown", clear);
    tree.addEventListener("dragstart", clear);
    tree.addEventListener("contextmenu", clear);
    window.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("keydown", key);
    return () => {
      window.clearTimeout(timer);
      tree.removeEventListener("pointerover", enter);
      tree.removeEventListener("pointerout", leave);
      tree.removeEventListener("focusin", enter);
      tree.removeEventListener("focusout", leave);
      tree.removeEventListener("pointerdown", clear);
      tree.removeEventListener("dragstart", clear);
      tree.removeEventListener("contextmenu", clear);
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("keydown", key);
    };
  }, []);
  useLayoutEffect(() => {
    const hint = popup.current;
    if (!label || !hint) return;
    const row = label.getBoundingClientRect();
    const left = Math.min(row.left, innerWidth - hint.offsetWidth - 8);
    const top = row.bottom + hint.offsetHeight + 12 <= innerHeight ? row.bottom + 4 : row.top - hint.offsetHeight - 4;
    hint.style.left = Math.max(8, left) + "px";
    hint.style.top = Math.max(8, top) + "px";
  }, [label]);
  return <><span ref={mount} hidden />{label && createPortal(
    <div ref={popup} role="tooltip" translate="no" className="folder-name-hint">{label.dataset.workTitle ? <WorkTitle text={label.dataset.workTitle} /> : label.textContent}</div>, label.closest("dialog") || document.body,
  )}</>;
}

// Keep the file name visible on narrow rails. Hover or focus reveals the full path.
export function WorkingPath({ root, path, reveal }: {
  root: string;
  path?: string;
  reveal: () => void;
}) {
  const full = path ? root.replace(/\/$/, "") + "/" + path : root;
  return (
    <div className="workspace-path">
      <button type="button" onClick={reveal} data-folder-label translate="no">
        <bdi dir="ltr">{full}</bdi>
      </button>
      <FolderNameHint key={full} />
    </div>
  );
}
