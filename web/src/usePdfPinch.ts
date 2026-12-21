import { useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";

type Magnify = MouseEvent & { scale: number };

// Only the page under the pointer is an anchor. The toolbars, other panes and
// the browser's visual viewport stay at their original scale.
function anchorAt(area: HTMLElement, event: MouseEvent) {
  const bounds = area.getBoundingClientRect();
  const x =
    event.clientX >= bounds.left && event.clientX < bounds.right
      ? event.clientX
      : bounds.left + area.clientWidth / 2;
  const y =
    event.clientY >= bounds.top && event.clientY < bounds.bottom
      ? event.clientY
      : bounds.top + area.clientHeight / 2;
  let best = Infinity;
  let anchor: {
    sheet: HTMLElement;
    x: number;
    y: number;
    u: number;
    v: number;
  };
  // Only mounted pages have a paint layer, even in a long continuous PDF.
  for (const sheet of area.querySelectorAll<HTMLElement>("[data-pdf-sheet]")) {
    const r = sheet.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const distance = Math.max(0, r.top - y, y - r.bottom);
    if (distance >= best) continue;
    best = distance;
    anchor = {
      sheet,
      x,
      y,
      u: (x - r.left) / r.width,
      v: (y - r.top) / r.height,
    };
    if (!distance) break;
  }
  return anchor;
}

// Resize the scrollable page boxes and their existing paint layers together.
// PDF.js only rasterizes the final zoom, never every tick of a pinch.
export function usePdfPinch(
  scroller: RefObject<HTMLDivElement>,
  pdf: object | undefined,
  zoom: number,
  minimum: number,
  commit: (zoom: number) => void,
) {
  const active = useRef(false);
  const save = useRef(commit);
  useLayoutEffect(() => {
    save.current = commit;
  });
  useLayoutEffect(() => {
    const area = scroller.current;
    if (!pdf || !area) return;
    let anchor: ReturnType<typeof anchorAt>;
    let next = zoom;
    let frame = 0;
    let timer = 0;
    let safari = false;
    let start = zoom;

    function paint() {
      frame = 0;
      if (!anchor?.sheet.isConnected) return;
      area.style.setProperty("--pdf-pinch", String(next / zoom));
      const { sheet, x, y, u, v } = anchor;
      const box = sheet.getBoundingClientRect();
      area.scrollLeft += box.left + box.width * u - x;
      area.scrollTop += box.top + box.height * v - y;
    }
    function finish() {
      clearTimeout(timer);
      safari = false;
      if (!active.current) return;
      if (frame) {
        cancelAnimationFrame(frame);
        paint();
      }
      active.current = false;
      anchor = undefined;
      // Swap the temporary factor for the persisted size in one paint.
      flushSync(() => save.current(next));
      area.style.removeProperty("--pdf-pinch");
    }
    function update(event: MouseEvent, value: number) {
      if (!Number.isFinite(value)) return;
      const limited = Math.max(Math.min(zoom, minimum), Math.min(4, value));
      if (limited === next) return;
      anchor ??= anchorAt(area, event);
      if (!anchor) return;
      active.current = true;
      next = limited;
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function wheel(e: WheelEvent) {
      // Chromium and Firefox deliver trackpad magnification as Ctrl+wheel.
      if (!e.ctrlKey || e.defaultPrevented) return;
      e.preventDefault();
      if (safari) return;
      // Pixel deltas are reduced by the display scale on Retina displays.
      const unit =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? area.clientHeight
            : window.devicePixelRatio || 1;
      update(e, next * Math.exp((-e.deltaY * unit) / 100));
      clearTimeout(timer);
      timer = window.setTimeout(finish, 140);
    }
    function gesture(e: Magnify) {
      e.preventDefault();
      if (e.type === "gestureend") {
        finish();
        return;
      }
      if (!safari || e.type === "gesturestart") {
        clearTimeout(timer);
        safari = true;
        start = next;
      }
      // WebKit reports the absolute scale since gesturestart.
      if (e.type === "gesturechange" && e.scale > 0) update(e, start * e.scale);
    }
    const events = ["gesturestart", "gesturechange", "gestureend"];
    area.addEventListener("wheel", wheel, { passive: false });
    for (const name of events)
      area.addEventListener(name, gesture, { passive: false });
    window.addEventListener("blur", finish);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      active.current = false;
      area.style.removeProperty("--pdf-pinch");
      area.removeEventListener("wheel", wheel);
      for (const name of events) area.removeEventListener(name, gesture);
      window.removeEventListener("blur", finish);
    };
  }, [scroller, pdf, zoom, minimum]);
  return active;
}
