import { useMemo, useState, type DragEvent } from "react";
import { useOrderMotion } from "./useOrderMotion";
import { treeDragImage } from "./treeDrag";
import type { Row } from "./shared";

const mime = "application/x-atlas-folder";
type Placement = "before" | "inside" | "after";
type Landing = { id: string; placement: Placement };
export type FolderMove = {
  source: Row;
  target: Row | null;
  placement: Placement;
};

export function useFolderDrag(nodes: Row[], move: (drop: FolderMove) => void) {
  const [source, setSource] = useState<Row | null>(null);
  const [landing, setLanding] = useState<Landing | null>(null);
  const measureOrder = useOrderMotion(nodes, "y");
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  function start(e: DragEvent, n: Row, name: string) {
    treeDragImage(e, name);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(mime, n.id);
    setSource(n);
    setLanding(null);
  }
  function end() {
    setSource(null);
    setLanding(null);
  }
  function leave(e: DragEvent, id: string) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setLanding((current) => (current?.id === id ? null : current));
    }
  }
  function handle(e: DragEvent, target: Row | null, linked = false) {
    if (!e.dataTransfer.types.includes(mime)) return false;
    e.stopPropagation();
    if (!source || !byId.has(source.id)) return true;
    const id = target?.id || "";
    let placement: Placement = "inside";
    if (target) {
      const box = e.currentTarget.getBoundingClientRect();
      const fraction = (e.clientY - box.top) / box.height;
      if (fraction < 0.25) placement = "before";
      else if (fraction > 0.75) placement = "after";
    }
    const parent = placement === "inside" ? id : target?.parent;
    const visited = new Set([source.id]);
    let invalid =
      id === source.id || (linked && (!parent || target?.view !== source.view));
    for (
      let next = byId.get(parent);
      next && !invalid;
      next = byId.get(next.parent)
    ) {
      invalid = visited.has(next.id);
      visited.add(next.id);
    }
    if (invalid) {
      e.dataTransfer.dropEffect = "none";
      setLanding(null);
      return true;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (e.type === "drop") {
      const same = e.dataTransfer.getData(mime) === source.id;
      end();
      if (same) {
        measureOrder(
          e.currentTarget.closest(".tree-scroll, .pc-folders"),
          source.id,
        );
        move({ source, target, placement });
      }
    } else {
      setLanding((current) =>
        current?.id === id && current.placement === placement
          ? current
          : { id, placement },
      );
    }
    return true;
  }
  return { source, landing, start, end, leave, handle };
}
