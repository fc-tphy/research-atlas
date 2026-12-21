import {
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useOrderMotion } from "./useOrderMotion";
import { t } from "./locale";
import {
  captureSplits,
  splitGeometry,
  visibleOffset,
  type SplitTree,
} from "./paneSplits";
import { dockEdge, planDock, type DockPlan } from "./tabDock";
import "./drag-feedback.css";

type Options = {
  tabs: unknown[];
  panes: { id: string; tab: string }[];
  active: string;
  tree?: SplitTree;
  reorder: (
    id: string,
    group?: string,
    target?: string,
    after?: boolean,
  ) => void;
  moveGroup: (id: string, target: string, after: boolean) => void;
  dock: (id: string, plan: DockPlan) => void;
  dragging?: (id: string) => void;
};
const tabSelector = ".rs-tab, .read-tab";
const groupSelector = ".rs-group-pill, .group-pill";
const zoneLabel = {
  top: "放到上方",
  bottom: "放到下方",
  left: "放到左侧",
  right: "放到右侧",
  center: "在此打开",
};
const distance = 5;
const belowRail = 14;

function layer(className: string, parent = document.body) {
  const el = document.createElement("div");
  el.className = className;
  el.setAttribute("aria-hidden", "true");
  parent.appendChild(el);
  return el;
}

// Keep the drag outside React. A pointer moving over a big PDF or notebook
// should only move the ghost, never render every tab and document again.
export function useTabDrag(options: Options) {
  const measureOrder = useOrderMotion(options.tabs, "x");
  const cancel = useRef<() => void>(undefined);
  useEffect(() => () => cancel.current?.(), []);
  return function grab(
    e: ReactPointerEvent<HTMLElement>,
    id: string,
    title: string,
  ) {
    if (
      e.button !== 0 ||
      !e.isPrimary ||
      (e.target as Element).closest(".tab-dismiss")
    )
      return;
    const source = e.currentTarget;
    const movingGroup = source.matches(groupSelector);
    const rail = source.closest<HTMLElement>(".rs-tab-scroll, .tab-strip");
    const root = source.closest<HTMLElement>(
      ".wa-center, .rs-center, .ex-center, .desk-main",
    );
    if (!rail || !root) return;
    cancel.current?.();
    const area = root.querySelector<HTMLElement>(
      ".workspace-editor-grid > .rs-panes, .reading-area.atlas-splits",
    );
    const { clientX: startX, clientY: startY, pointerId } = e;
    const events = new AbortController();
    const listener = { signal: events.signal, capture: true };
    const visible =
      options.panes.find((p) => p.tab === id && p.id === options.active) ||
      options.panes.find((p) => p.tab === id);
    const fresh = crypto.randomUUID();
    let base = options.tree;
    let ghost: HTMLElement, preview: HTMLElement;
    let marked: HTMLElement | undefined;
    let drop: (() => void) | undefined;
    let x = startX,
      y = startY,
      frame = 0,
      previous = "";

    function clearMark() {
      if (marked) delete marked.dataset.tabLanding;
      marked = undefined;
      preview.hidden = true;
      drop = undefined;
    }
    function mark(row: HTMLElement, landing: string) {
      if (marked === row && row.dataset.tabLanding === landing) return;
      clearMark();
      marked = row;
      row.dataset.tabLanding = landing;
    }
    function reorder(group?: string, target?: string, after?: boolean) {
      measureOrder(rail, id);
      options.reorder(id, group, target, after);
    }
    function onRail(rect: DOMRect, hit: Element | null) {
      const speed = x > rect.right - 22 ? 8 : x < rect.left + 22 ? -8 : 0;
      if (
        speed &&
        (speed < 0
          ? rail.scrollLeft > 0
          : rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 1)
      ) {
        frame = requestAnimationFrame(() => {
          rail.scrollLeft += speed;
          paint();
        });
      }
      const group = hit?.closest<HTMLElement>(groupSelector);
      let tab = hit?.closest<HTMLElement>(tabSelector);
      if (movingGroup) {
        const dest =
          group?.dataset.group || tab?.dataset.group || tab?.dataset.tab;
        if (dest === id || (!dest && hit !== rail)) return clearMark();
        const rows = Array.from(
          rail.querySelectorAll<HTMLElement>(
            tabSelector + ", " + groupSelector,
          ),
        );
        const block = rows.filter(
          (row) => dest && (row.dataset.group || row.dataset.tab) === dest,
        );
        const first = block[0] || rows[0],
          last = block.at(-1) || rows.at(-1);
        if (!first || !last) return clearMark();
        const after =
          x >=
          (first.getBoundingClientRect().left +
            last.getBoundingClientRect().right) /
            2;
        const target =
          dest || (after ? "" : first.dataset.group || first.dataset.tab);
        mark(after ? last : first, after ? "after" : "before");
        drop = () => {
          measureOrder(rail, id);
          options.moveGroup(id, target, after);
        };
        return;
      }
      // Unoccupied space beyond the last label is a useful end-of-list target.
      if (!tab && !group && hit === rail) {
        const last = Array.from(
          rail.querySelectorAll<HTMLElement>(tabSelector),
        ).at(-1);
        if (
          last &&
          x >= last.getBoundingClientRect().right &&
          !last.dataset.group
        )
          tab = last;
        else if (
          last &&
          source.dataset.group &&
          x >= last.getBoundingClientRect().right
        ) {
          mark(rail, "end");
          drop = () => reorder();
          return;
        }
      }
      if (group && rail.contains(group)) {
        const bounds = group.getBoundingClientRect();
        if (x < bounds.left + 5) {
          mark(group, "before");
          drop = () => reorder(undefined, group.dataset.group, false);
        } else {
          mark(group, "group");
          drop = () => reorder(group.dataset.group);
        }
      } else if (tab && tab !== source && rail.contains(tab)) {
        const box = tab.getBoundingClientRect();
        const after = x >= box.left + box.width / 2;
        const outside =
          tab.dataset.group &&
          x >= box.right - 6 &&
          (tab.nextElementSibling as HTMLElement)?.dataset.group !==
            tab.dataset.group;
        mark(tab, outside ? "outside" : after ? "after" : "before");
        drop = () =>
          reorder(
            outside ? undefined : tab.dataset.group,
            tab.dataset.tab,
            after,
          );
      } else clearMark();
    }
    function paint() {
      cancelAnimationFrame(frame);
      const dx = Math.max(
        4,
        Math.min(x + 12, innerWidth - ghost.offsetWidth - 4),
      );
      const dy = Math.max(
        4,
        y + 16 + ghost.offsetHeight >= innerHeight
          ? y - ghost.offsetHeight - 10
          : y + 16,
      );
      ghost.style.transform = "translate3d(" + dx + "px," + dy + "px,0)";
      const r = rail.getBoundingClientRect();
      const hit = document.elementFromPoint(x, y);
      if (hit && rail.contains(hit)) {
        previous = "";
        onRail(r, hit);
        return;
      }
      const track = hit?.closest<HTMLElement>(
        ".rs-panes > .split-track, .reading-area > .split-track",
      );
      if (
        movingGroup ||
        !area ||
        !track ||
        track.parentElement !== area ||
        y < r.bottom + belowRail
      ) {
        previous = "";
        clearMark();
        return;
      }
      const target = track.dataset.track;
      if (!options.panes.some((p) => p.id === target)) return clearMark();
      const edge = dockEdge(x, y, track.getBoundingClientRect());
      const key = target + ":" + edge;
      if (key === previous) return;
      previous = key;
      if (marked) clearMark();
      base ||= captureSplits(
        root,
        options.panes.map((p) => p.id),
      );
      const plan = planDock(base, visible?.id, target, edge, fresh);
      if (!plan) return clearMark();
      const bounds = area.getBoundingClientRect();
      const box = splitGeometry(
        plan.tree,
        area.clientWidth,
        area.clientHeight,
      ).boxes.get(plan.active);
      const left = bounds.left + area.clientLeft,
        top = bounds.top + area.clientTop;
      const offset = visibleOffset(area, box);
      const px = left + box.left - offset.left,
        py = top + box.top - offset.top;
      // Clip the preview to the workspace even if minimum pane sizes cause scrolling.
      const w =
        Math.min(left + area.clientWidth, px + box.width) - Math.max(left, px);
      const h =
        Math.min(top + area.clientHeight, py + box.height) - Math.max(top, py);
      const rect =
        plan.action === "focus"
          ? track.getBoundingClientRect()
          : {
              left: Math.max(left, px),
              top: Math.max(top, py),
              width: w,
              height: h,
            };
      preview.style.left = rect.left + 3 + "px";
      preview.style.top = rect.top + 3 + "px";
      preview.style.width = rect.width - 6 + "px";
      preview.style.height = rect.height - 6 + "px";
      preview.dataset.edge = edge;
      preview.firstElementChild.textContent = t(
        plan.action === "swap" ? "交换窗格" : zoneLabel[edge],
      );
      preview.hidden = false;
      drop = () => options.dock(id, plan);
    }
    function move(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX;
      y = ev.clientY;
      if (!ghost) {
        if (Math.hypot(x - startX, y - startY) < distance) return;
        if (!source.isConnected || !ev.buttons) return stop();
        if (ev.isTrusted) source.setPointerCapture(pointerId);
        source.dataset.tabMoving = "true";
        if (movingGroup)
          for (const row of rail.querySelectorAll<HTMLElement>(tabSelector)) {
            if (row.dataset.group === id) row.dataset.tabMoving = "true";
          }
        document.body.classList.add("atlas-moving-tab");
        preview = layer("atlas-tab-preview");
        layer("atlas-dock-label", preview);
        preview.hidden = true;
        ghost = layer("atlas-tab-ghost");
        ghost.textContent = title;
        options.dragging?.(id);
      }
      ev.preventDefault();
      paint();
    }
    function stop() {
      events.abort();
      cancel.current = undefined;
      if (!ghost) return;
      cancelAnimationFrame(frame);
      clearMark();
      if (source.hasPointerCapture(pointerId))
        source.releasePointerCapture(pointerId);
      delete source.dataset.tabMoving;
      if (movingGroup)
        for (const row of rail.querySelectorAll<HTMLElement>(
          "[data-tab-moving]",
        ))
          delete row.dataset.tabMoving;
      document.body.classList.remove("atlas-moving-tab");
      ghost.remove();
      preview.remove();
      options.dragging?.("");
      // A release on the original button can synthesize a click even after
      // Escape. Never swallow a keyboard click or the user's next press.
      const block = new AbortController();
      const reset = () => block.abort();
      source.addEventListener(
        "click",
        (ev) => {
          if (ev instanceof MouseEvent && ev.detail && ev.button === 0) {
            ev.stopImmediatePropagation();
            ev.preventDefault();
          }
          reset();
        },
        { capture: true, signal: block.signal },
      );
      window.addEventListener("pointerdown", reset, {
        capture: true,
        signal: block.signal,
      });
      window.setTimeout(reset, 600);
    }
    cancel.current = stop;
    window.addEventListener("pointermove", move, listener);
    window.addEventListener(
      "pointerup",
      (ev) => {
        if (ev.pointerId !== pointerId) return;
        if (ghost && (x !== ev.clientX || y !== ev.clientY)) {
          x = ev.clientX;
          y = ev.clientY;
          paint();
        }
        const apply = drop;
        stop();
        apply?.();
      },
      listener,
    );
    window.addEventListener("pointercancel", stop, listener);
    window.addEventListener("blur", stop, { signal: events.signal });
    window.addEventListener("resize", stop, listener);
    source.addEventListener(
      "lostpointercapture",
      (ev) => {
        if (ev.target === source) stop();
      },
      listener,
    );
    window.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key === "Escape" && ghost) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          stop();
        }
      },
      listener,
    );
  };
}
