import React, { useEffect, useRef, useState } from "react";
import { moveInMenu } from "./menuInteraction";

// Only for transient menus. Persistent sections keep native details behavior.
export function DisclosureMenu({ className, children }: React.PropsWithChildren<{ className: string }>) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const node = ref.current;
    const leave = (e: Event) => {
      if (!node.contains(e.target as Node)) node.open = false;
    };
    document.addEventListener("pointerdown", leave, true);
    document.addEventListener("focusin", leave, true);
    return () => {
      document.removeEventListener("pointerdown", leave, true);
      document.removeEventListener("focusin", leave, true);
    };
  }, [open]);
  return (
    <details
      className={className}
      ref={ref}
      onToggle={e => setOpen(e.currentTarget.open)}
      onKeyDown={e => {
        const node = e.currentTarget;
        if (!node.open || !node.contains(e.target as Node) || e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          node.open = false;
          node.querySelector("summary")?.focus({ preventScroll: true });
        } else moveInMenu(node, e.nativeEvent);
      }}
    >
      {children}
    </details>
  );
}
