import { canStartDrag } from "./primaryDrag";
import {
  useEffect,
  useEffectEvent,
  useRef,
  type RefObject,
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
import {
  dockEdge,
  planBetween,
  planDock,
  workspaceEdge,
  type DockPlan,
  type Side,
} from "./tabDock";
import "./drag-feedback.css";

type Options = {
  stripRef: RefObject<HTMLElement | null>;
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
const outerLabel: Record<Side, string> = {
  top: "上方整行",
  bottom: "下方整行",
  left: "左侧整列",
  right: "右侧整列",
};
const distance = 5;
const belowRail = 14;
const holdDelay = 230;
export const workspaceSelector = ".wa-center, .rs-center, .ex-center, .desk-main";
const trackSelector = ".rs-panes > .split-track, .reading-area > .split-track";
const controls =
  "button, a, input, textarea, select, summary, label, [contenteditable=true], [draggable=true], [role=button], [role=menu], [role=dialog], [tabindex], .cm-editor";

function layer(className: string, parent = document.body) {
  const el = document.createElement("div");
  el.className = className;
  el.setAttribute("aria-hidden", "true");
  parent.appendChild(el);
  return el;
}

// Show the resulting arrangement, including the panes that will move to
// make room. Keep the map off the document surfaces and out of hit testing.
function layoutMap(geometry: ReturnType<typeof splitGeometry>, active: string) {
  const map = document.createElement("span");
  map.className = "atlas-dock-map";
  const boxes = [...geometry.boxes.values()];
  const width = Math.max(...boxes.map((box) => box.left + box.width));
  const height = Math.max(...boxes.map((box) => box.top + box.height));
  for (const [id, box] of geometry.boxes) {
    const cell = document.createElement("span");
    if (id === active) cell.className = "active";
    cell.style.left = (box.left / width) * 100 + "%";
    cell.style.top = (box.top / height) * 100 + "%";
    cell.style.width = (box.width / width) * 100 + "%";
    cell.style.height = (box.height / height) * 100 + "%";
    map.appendChild(cell);
  }
  return map;
}

// Keep the drag outside React. A pointer moving over a big PDF or notebook
// should only move the ghost, never render every tab and document again.
export function useTabDrag(options: Options) {
  const measureOrder = useOrderMotion(options.tabs, "x");
  const cancel = useRef<() => void>(undefined);
  useEffect(() => () => cancel.current?.(), []);
  const multiple = options.panes.length > 1;
  const press = useEffectEvent((e: PointerEvent) => {
    const target = e.target;
    if (!(target instanceof Element) || !canStartDrag(e)) return;
    const bar = target.closest("[data-pane-drag]");
    if (!bar) return;
    const track = target.closest<HTMLElement>(trackSelector);
    const rail = options.stripRef.current;
    if (
      !track ||
      !rail ||
      track.closest(workspaceSelector) !== rail.closest(workspaceSelector)
    )
      return;
    // A focusable pane may itself contain the bar. Only exclude controls
    // inside the bar, including disabled actions and their icons.
    if (bar.contains(target.closest(controls))) return;
    const pane = options.panes.find((p) => p.id === track.dataset.track);
    if (!pane?.tab) return;
    const label = rail.querySelector<HTMLElement>(
      `[data-tab="${CSS.escape(pane.tab)}"] > button`,
    );
    grab(
      e,
      pane.tab,
      label?.getAttribute("aria-label") || label?.innerText || t("移动窗格"),
      track,
    );
  });
  useEffect(() => {
    if (!multiple) return;
    document.addEventListener("pointerdown", press, true);
    return () => document.removeEventListener("pointerdown", press, true);
  }, [multiple]);
  return grab;
  function grab(
    e: ReactPointerEvent<HTMLElement> | PointerEvent,
    id: string,
    title: string,
    trackSource?: HTMLElement,
  ) {
    if (!canStartDrag(e) || (e.target as Element).closest(".tab-dismiss"))
      return;
    const source = trackSource ?? (e.currentTarget as HTMLElement);
    const movingGroup = source.matches(groupSelector);
    const rail = options.stripRef.current;
    const root = source.closest<HTMLElement>(workspaceSelector);
    if (!rail || !root) return;
    cancel.current?.();
    const area = root.querySelector<HTMLElement>(
      ".workspace-editor-grid > .rs-panes, .reading-area.atlas-splits",
    );
    const { clientX: startX, clientY: startY, pointerId } = e;
    const events = new AbortController();
    const listener = { signal: events.signal, capture: true };
    const visible = trackSource
      ? options.panes.find((p) => p.id === trackSource.dataset.track)
      : options.panes.find((p) => p.tab === id && p.id === options.active) ||
        options.panes.find((p) => p.tab === id);
    const fresh = crypto.randomUUID();
    let base = options.tree;
    let ghost: HTMLElement, preview: HTMLElement;
    let guides: HTMLElement | undefined;
    let marked: HTMLElement | undefined;
    let drop: (() => void) | undefined;
    let timer = 0;
    let x = startX,
      y = startY,
      frame = 0,
      previous = "";

    function clearMark() {
      previous = "";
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
      if (!trackSource && hit && rail.contains(hit)) {
        if (guides) guides.hidden = true;
        previous = "";
        onRail(r, hit);
        return;
      }
      if (
        movingGroup ||
        !area ||
        !area.contains(hit) ||
        (!multiple && y < r.bottom + belowRail)
      ) {
        if (guides) guides.hidden = true;
        return clearMark();
      }
      const bounds = area.getBoundingClientRect();
      const outer = multiple ? workspaceEdge(x, y, bounds) : undefined;
      if (multiple && (!guides || guides.hidden)) {
        if (!guides) {
          guides = layer("atlas-dock-guides");
          for (const side of Object.keys(outerLabel))
            layer("atlas-dock-guide " + side, guides);
        }
        guides.style.left = bounds.left + "px";
        guides.style.top = bounds.top + "px";
        guides.style.width = bounds.width + "px";
        guides.style.height = bounds.height + "px";
        guides.hidden = false;
      }
      // Holding still over a header on the outer edge must never redock it.
      if (trackSource && Math.hypot(x - startX, y - startY) < distance) {
        if (guides) guides.dataset.side = "";
        return clearMark();
      }
      const track = hit?.closest<HTMLElement>(trackSelector);
      const divider = hit?.closest<HTMLElement>(".split-handle");
      const between =
        !outer && divider?.parentElement === area
          ? (divider.nextElementSibling as HTMLElement)?.dataset.track
          : undefined;
      const target =
        track?.parentElement === area ? track.dataset.track : undefined;
      if (!outer && !between && !options.panes.some((p) => p.id === target))
        return clearMark();
      const paneBounds = () => (track.querySelector(":scope > :is(.rs-pane,.reader-pane)") ?? track).getBoundingClientRect();
      const edge =
        outer ||
        (between ? "center" : dockEdge(x, y, paneBounds()));
      const key = outer
        ? "outer:" + outer
        : between
          ? "between:" + between
          : target + ":" + edge;
      if (key === previous) return;
      if (marked) clearMark();
      if (guides) guides.dataset.side = outer || "";
      base ||= captureSplits(
        root,
        options.panes.map((p) => p.id),
      );
      const plan = between
        ? planBetween(base, visible?.id, between, fresh)
        : planDock(base, visible?.id, outer ? null : target, edge, fresh);
      if (!plan) return clearMark();
      previous = key;
      const geometry = splitGeometry(
        plan.tree,
        area.clientWidth,
        area.clientHeight,
      );
      const box = geometry.boxes.get(plan.active);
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
          ? paneBounds()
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
      preview.dataset.edge = between ? "between" : edge;
      preview.dataset.scope = outer
        ? "workspace"
        : between
          ? "divider"
          : "pane";
      const label = outer
        ? outerLabel[outer]
        : between
          ? "插入窗格"
          : plan.action === "swap"
            ? "交换窗格"
            : zoneLabel[edge];
      preview.firstElementChild.replaceChildren(
        layoutMap(geometry, plan.active),
        t(label),
      );
      preview.hidden = false;
      drop = () => options.dock(id, plan);
    }
    function start() {
      if (!source.isConnected || !rail.isConnected) return stop();
      if (e.isTrusted) {
        try {
          source.setPointerCapture(pointerId);
        } catch {
          return stop();
        }
      }
      if (!trackSource) source.dataset.tabMoving = "true";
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
    function move(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      if (!source.isConnected || !ev.buttons) return stop();
      x = ev.clientX;
      y = ev.clientY;
      if (!ghost) {
        if (Math.hypot(x - startX, y - startY) < distance) return;
        if (trackSource) return stop();
        start();
        if (!ghost) return;
      }
      ev.preventDefault();
      paint();
    }
    function stop() {
      clearTimeout(timer);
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
      guides?.remove();
      options.dragging?.("");
      if (trackSource) return;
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
        if (ev.key === "Escape" && (ghost || trackSource)) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          stop();
        }
      },
      listener,
    );
    if (trackSource) {
      timer = window.setTimeout(() => {
        start();
        if (ghost) paint();
      }, holdDelay);
    }
  }
}
