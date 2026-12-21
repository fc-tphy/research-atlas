import { useEffect, useRef, useState, type MouseEvent } from "react";

// The single focus still drives the workspace. Only visible sources participate
// in a share, even if a group was collapsed after the user selected its rows.
export function useSourceSelection(
  visible: string[],
  focus: string | null,
  select: (id: string) => void,
) {
  const [selection, setSelection] = useState<string[]>([]);
  const anchor = useRef("");
  const focused = focus && visible.includes(focus) ? focus : "";
  const marks = new Set(
    focused && selection.includes(focused) ? selection : [focused],
  );
  const ids = visible.filter((id) => marks.has(id));

  useEffect(() => {
    if (!selection.length) return;
    if (!selection.includes(focused)) {
      setSelection([]);
      return;
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") setSelection([]);
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [focused, selection]);

  function pick(id: string, e?: MouseEvent) {
    const start = visible.indexOf(
      visible.includes(anchor.current) ? anchor.current : focused,
    );
    let next = [id];
    if (e?.shiftKey && start !== -1) {
      const end = visible.indexOf(id);
      next = visible.slice(Math.min(start, end), Math.max(start, end) + 1);
    } else {
      anchor.current = id;
      if (e?.metaKey || e?.ctrlKey)
        next = ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id];
    }
    setSelection(next.length > 1 ? next : []);
    select(next.includes(id) ? id : next.at(-1) || "");
  }

  function context(id: string) {
    if (ids.includes(id)) return ids;
    pick(id);
    return [id];
  }
  return { ids, pick, context };
}
