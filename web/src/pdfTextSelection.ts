import { useEffect, type RefObject } from "react";
import { coordinates, flowFor } from "./pdfReferenceText";

type Flow = ReturnType<typeof flowFor>;
type Run = Flow["runs"][number];
type Point = { node: Text; offset: number };

function axes(x: number, y: number, rotation: number) {
  switch (rotation) {
    case 90:
      return [y, -x];
    case 180:
      return [-x, -y];
    case 270:
      return [-y, x];
    default:
      return [x, y];
  }
}

// In a PDF the browser has no lines, just absolutely positioned text runs.
// Project gaps onto the nearest printed line before resolving the exact caret.
export function pdfTextPoint(
  layer: HTMLElement,
  flow: Flow,
  event: Pick<MouseEvent, "clientX" | "clientY">,
  mode: "glyph" | "caret" | "drag",
) {
  const angle = Number(layer.dataset.mainRotation) || 0;
  const origin = layer.getBoundingClientRect();
  const [x, y] = axes(
    event.clientX + flow.origin.left - origin.left,
    event.clientY + flow.origin.top - origin.top,
    angle,
  );
  const [u] = axes(event.clientX, event.clientY, angle);
  let closest: Run,
    best = Infinity;
  for (const run of flow.runs) {
    const [l, t, r, b] = coordinates(run.box, angle);
    const outside = Math.max(0, l - x, x - r);
    const distance =
      Math.abs(y - (t + b) / 2) +
      Math.min(outside * 0.28, (b - t) * 0.9) +
      outside * 0.018;
    if (distance < best) {
      closest = run;
      best = distance;
    }
  }
  if (!closest?.node.isConnected) return;
  const node = closest.node;
  const [left, top, right, bottom] = coordinates(closest.box, angle);
  const height = bottom - top;
  if (
    mode !== "drag" &&
    (y < top - 2 || y > bottom + 2 || x < left - height || x > right + height)
  )
    return;
  const range = document.createRange();
  const rtl = node.parentElement.dir === "rtl";
  let lo = 0,
    hi = node.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    range.setStart(node, mid);
    range.setEnd(node, mid + 1);
    const [start, , end] = coordinates(range.getBoundingClientRect(), angle);
    // Navigation needs the glyph under the pointer. A selection caret
    // instead sits on the nearest side of that glyph.
    const edge = mode === "glyph" ? (rtl ? start : end) : (start + end) / 2;
    if (rtl ? u < edge : u >= edge) lo = mid + 1;
    else hi = mid;
  }
  if (mode === "glyph" && lo === node.length && lo) lo--;
  if (lo && /[\uDC00-\uDFFF]/.test(node.data[lo] || "")) lo--;
  return { node, offset: lo };
}

function locate(layer: HTMLElement, flow: Flow, event: MouseEvent, clicks: number) {
  const point = pdfTextPoint(layer, flow, event, clicks >= 2 ? "caret" : "drag");
  if (!point) return;
  if (clicks < 2) return [point, point];

  const closest = flow.byNode.get(point.node);
  const angle = Number(layer.dataset.mainRotation) || 0;
  const [, top, , bottom] = coordinates(closest.box, angle);
  const height = bottom - top;
  const index = flow.runs.indexOf(closest);
  const sameLine = (a: Run, b: Run) => {
    if (!a || !b) return false;
    const [l, t, , bottomB] = coordinates(b.box, angle);
    const [, topA, r, bottomA] = coordinates(a.box, angle);
    return (
      Math.abs((t + bottomB - topA - bottomA) / 2) < height * 0.6 &&
      l - r < height * 1.6 &&
      l - r > -height * 0.8
    );
  };
  let a = index,
    b = index;
  while (a > 0 && sameLine(flow.runs[a - 1], flow.runs[a])) a--;
  while (b + 1 < flow.runs.length && sameLine(flow.runs[b], flow.runs[b + 1]))
    b++;
  let first = flow.runs[a],
    last = flow.runs[b];
  if (clicks >= 3)
    return [
      { node: first.node, offset: 0 },
      { node: last.node, offset: last.node.length },
    ];
  const line = flow.text.slice(first.start, last.end);
  const pos = closest.start - first.start + point.offset;
  const segments = new Intl.Segmenter(undefined, {
    granularity: "word",
  }).segment(line);
  const current = segments.containing(Math.min(pos, line.length - 1));
  const word = current?.isWordLike
    ? current
    : segments.containing(Math.max(0, pos - 1));
  if (!word) return [point, point];
  const from = first.start + word.index,
    to = from + word.segment.length;
  while (a < b && flow.runs[a].end <= from) a++;
  while (b > a && flow.runs[b].start >= to) b--;
  first = flow.runs[a];
  last = flow.runs[b];
  return [
    { node: first.node, offset: Math.max(0, from - first.start) },
    { node: last.node, offset: Math.min(last.node.length, to - last.start) },
  ];
}

function select(a: Point, b: Point) {
  if (a.node.isConnected && b.node.isConnected)
    window.getSelection()?.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
}

// The canvas and all text nodes are replaced together on zoom and resize.
// Preserve only a live selection on the same, unchanged page. A text offset
// survives PDF.js splitting or joining runs, including a backwards drag.
export function replacePdfText(
  layer: HTMLElement,
  next: HTMLElement,
  samePage: boolean,
) {
  const sel = window.getSelection();
  const keep =
    samePage &&
    sel?.anchorNode instanceof Text &&
    sel.focusNode instanceof Text &&
    (layer.contains(sel.anchorNode) || layer.contains(sel.focusNode)) &&
    (layer.contains(sel.anchorNode) || layer.closest(".pdf-scroll, .wa-pages")?.contains(sel.anchorNode)) &&
    (layer.contains(sel.focusNode) || layer.closest(".pdf-scroll, .wa-pages")?.contains(sel.focusNode)) &&
    layer.textContent === next.textContent;

  function mapPoint(node: Node, offset: number): Point | undefined {
    if (!layer.contains(node)) return { node: node as Text, offset };
    const prefix = document.createRange();
    prefix.selectNodeContents(layer);
    prefix.setEnd(node, offset);
    let left = prefix.toString().length;
    const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT);
    for (
      let item = walker.nextNode() as Text;
      item;
      item = walker.nextNode() as Text
    ) {
      if (left < item.length || (left === item.length && offset > 0))
        return { node: item, offset: left };
      left -= item.length;
    }
  }
  const anchor = keep && mapPoint(sel.anchorNode, sel.anchorOffset);
  const focus = keep && mapPoint(sel.focusNode, sel.focusOffset);
  const range = document.createRange();
  range.selectNodeContents(next);
  layer.replaceChildren(range.extractContents());
  if (anchor && focus) select(anchor, focus);
}

export function usePdfTextSelection(
  host: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  useEffect(() => {
    const sheet = host.current;
    if (!sheet || !enabled) return;
    let stop: () => void;
    function down(event: MouseEvent) {
      if (
        event.button ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.defaultPrevented ||
        (event.target as Element).closest("button, input, textarea")
      )
        return;
      const layer = sheet.querySelector<HTMLElement>(".textLayer");
      if (!layer) return;
      let flow = flowFor(layer, layer.getBoundingClientRect());
      const start = locate(layer, flow, event, event.detail);
      if (!start) return;
      event.preventDefault();
      stop?.();
      const sel = window.getSelection();
      if (
        event.shiftKey &&
        layer.contains(sel?.anchorNode) &&
        sel.anchorNode instanceof Text
      )
        start[0] = { node: sel.anchorNode, offset: sel.anchorOffset };
      // Prevent the previously focused editor from reclaiming the DOM
      // selection on its next update. Keep the page stationary.
      sheet
        .closest<HTMLElement>(".pdf-scroll, .wa-pages")
        ?.focus({ preventScroll: true });
      select(start[0], start[1]);
      const scroll = sheet.closest<HTMLElement>(".pdf-scroll, .wa-pages");
      let last: PointerEvent | undefined, frame = 0;
      function extend() {
        frame = 0;
        if (!last || !scroll) return;
        const box = scroll.getBoundingClientRect();
        const y = last.clientY;
        const delta = Math.min(0, y - box.top - 24) + Math.max(0, y - box.bottom + 24);
        if (!delta) return;
        const before = scroll.scrollTop;
        scroll.scrollTop += Math.sign(delta) * Math.min(22, Math.ceil(Math.abs(delta) / 3));
        if (scroll.scrollTop !== before) move(last);
      }
      function resync() {
        if (last) move(last);
      }
      function move(e: PointerEvent) {
        if (
          Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) < 2
        )
          return;
        if (!start[0].node.isConnected) {
          if (
            !(sel?.anchorNode instanceof Text) ||
            !layer.contains(sel.anchorNode)
          )
            return;
          start[0] = { node: sel.anchorNode, offset: sel.anchorOffset };
          flow = flowFor(layer, layer.getBoundingClientRect());
        }
        last = e;
        if (scroll && !frame) frame = requestAnimationFrame(extend);
        let target = layer;
        const original = layer.getBoundingClientRect();
        if (scroll && (e.clientY < original.top || e.clientY > original.bottom)) {
          // Cross the page gap only inside this reader, even in split view.
          let distance = Infinity;
          for (const other of scroll.querySelectorAll<HTMLElement>("[data-pdf-sheet] .textLayer")) {
            if (!other.childNodes.length || other.closest(".pdf-scroll, .wa-pages") !== scroll) continue;
            const rect = other.getBoundingClientRect();
            const dy = Math.max(0, rect.top - e.clientY, e.clientY - rect.bottom);
            if (rect.height && dy < distance) { distance = dy; target = other; }
            if (!distance) break;
          }
        }
        const next = target === layer ? flow : flowFor(target, target.getBoundingClientRect());
        const end = locate(target, next, e, 1)?.[0];
        if (end) select(start[0], end);
      }
      function up(e: PointerEvent) {
        move(e);
        stop();
      }
      scroll?.addEventListener("scroll", resync, { passive: true });
      stop = () => {
        last = undefined;
        cancelAnimationFrame(frame);
        scroll?.removeEventListener("scroll", resync);
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", stop, true);
        window.removeEventListener("blur", stop);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", stop, true);
      window.addEventListener("blur", stop);
    }
    sheet.addEventListener("mousedown", down);
    return () => {
      sheet.removeEventListener("mousedown", down);
      stop?.();
    };
  }, [enabled, host]);
}
