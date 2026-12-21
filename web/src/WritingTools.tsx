import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";

// Each pane decides independently when its secondary tools need a menu.
export function WritingTools({
  label,
  children,
  primary,
  trailing,
}: {
  label: string;
  children: React.ReactNode;
  primary?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = group.current?.closest<HTMLElement>(".wa-bar");
    if (!bar) return;
    // Measure the fixed toolbar, never the changing width of its children.
    const measure = () => setCompact(bar.clientWidth < 264);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (!group.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [open]);
  return (
    <div
      className="wa-extra"
      ref={group}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      {!compact && primary}
      <button
        ref={button}
        className="wa-extra-toggle"
        title={label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal />
      </button>
      <div className="wa-extra-items" onClick={() => setOpen(false)}>
        {compact && primary}
        {compact && trailing}
        {children}
      </div>
      {!compact && trailing}
    </div>
  );
}
