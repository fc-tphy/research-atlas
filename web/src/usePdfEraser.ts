import { useRef, useState, type PointerEvent } from "react";
import type { PdfMark } from "./PdfMarkup";

type Point = { x: number; y: number };
type Box = { left: number; top: number; right: number; bottom: number };
type Stroke = Point & {
  pointer: number;
  view: HTMLElement;
  marks: Set<string>;
};

// CSS pixels keep the displayed rubber and the hit area the same size at every PDF zoom.
const width = 24,
  height = 16,
  halfW = width / 2,
  halfH = height / 2;
const artwork =
  '<svg xmlns="http://www.w3.org/2000/svg" width="' +
  width +
  '" height="' +
  height +
  '" viewBox="0 0 24 16">' +
  '<rect x=".5" y=".5" width="23" height="15" rx="2" fill="#f3b6ac" fill-opacity=".8" stroke="#282c32"/>' +
  '<path d="M12 1h9q2 0 2 2v10q0 2-2 2H8z" fill="#67788d" fill-opacity=".95"/>' +
  '<path d="M12 2 8.5 14m7-11-1 4m4-4-1 4" fill="none" stroke="#e9edf1"/>' +
  '<rect x="1.5" y="1.5" width="21" height="13" rx="1" fill="none" stroke="#fff" stroke-opacity=".85"/></svg>';
export const eraserCursor =
  'url("data:image/svg+xml,' +
  encodeURIComponent(artwork) +
  '") ' +
  halfW +
  " " +
  halfH +
  ", crosshair";

// Clip a segment to the visible part of the page or scrollport.
function clipLine(a: Point, b: Point, box: Box): [Point, Point] | null {
  let from = 0,
    to = 1;
  for (const [start, end, low, high] of [
    [a.x, b.x, box.left, box.right],
    [a.y, b.y, box.top, box.bottom],
  ]) {
    const d = end - start;
    if (!d) {
      if (start < low || start > high) return null;
      continue;
    }
    const lo = (low - start) / d,
      hi = (high - start) / d;
    from = Math.max(from, Math.min(lo, hi));
    to = Math.min(to, Math.max(lo, hi));
    if (from > to) return null;
  }
  const at = (t: number) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  return [at(from), at(to)];
}
function intersection(a: Box, b: Box): Box | null {
  const left = Math.max(a.left, b.left),
    right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top),
    bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, right, top, bottom } : null;
}
function touchesBox(a: Point, b: Point, box: Box) {
  return !!clipLine(a, b, {
    left: box.left - halfW,
    right: box.right + halfW,
    top: box.top - halfH,
    bottom: box.bottom + halfH,
  });
}
function inkTouched(
  a: Point,
  b: Point,
  line: SVGPolylineElement,
  visible: Box,
) {
  const strokeBox = line.getBoundingClientRect();
  const radius = parseFloat(getComputedStyle(line).strokeWidth) / 2;
  if (
    !touchesBox(a, b, {
      left: strokeBox.left - radius,
      right: strokeBox.right + radius,
      top: strokeBox.top - radius,
      bottom: strokeBox.bottom + radius,
    })
  )
    return false;
  const matrix = line.getScreenCTM();
  if (!matrix || !line.points.length) return false;
  let start = line.points.getItem(0).matrixTransform(matrix);
  for (let i = 0; i < line.points.length; i++) {
    const end = line.points.getItem(i).matrixTransform(matrix);
    const part = clipLine(start, end, visible);
    start = end;
    if (!part) continue;
    const [p, q] = part;
    // Separating axes for the swept eraser rectangle and this segment of visible ink.
    const axes = [
      [1, 0],
      [0, 1],
      [a.y - b.y, b.x - a.x],
      [p.y - q.y, q.x - p.x],
    ];
    if (
      axes.every(([x, y]) => {
        const centerDistance =
          Math.abs((a.x + b.x - p.x - q.x) * x + (a.y + b.y - p.y - q.y) * y) /
          2;
        const halfSegments =
          (Math.abs((b.x - a.x) * x + (b.y - a.y) * y) +
            Math.abs((q.x - p.x) * x + (q.y - p.y) * y)) /
          2;
        return (
          centerDistance <=
          halfSegments +
            halfW * Math.abs(x) +
            halfH * Math.abs(y) +
            radius * Math.hypot(x, y)
        );
      })
    )
      return true;
  }
  return false;
}
function markBox(mark: HTMLElement): Box {
  let { left, right, top, bottom } = mark.getBoundingClientRect();
  if (mark.dataset.style === "underline") {
    const border = getComputedStyle(mark);
    switch (mark.dataset.rotation) {
      case "90":
        right = left + parseFloat(border.borderLeftWidth);
        break;
      case "180":
        bottom = top + parseFloat(border.borderTopWidth);
        break;
      case "270":
        left = right - parseFloat(border.borderRightWidth);
        break;
      default:
        top = bottom - parseFloat(border.borderBottomWidth);
    }
  }
  return { left, right, top, bottom };
}

export function usePdfEraser(
  active: boolean,
  marks: PdfMark[],
  erase: (marks: PdfMark[]) => void,
) {
  const stroke = useRef<Stroke | null>(null);
  const [preview, setPreview] = useState<Set<string>>(() => new Set());
  function sample(view: HTMLElement, current: Stroke, x: number, y: number) {
    const viewport = view.getBoundingClientRect();
    const bounds = {
      left: viewport.left + view.clientLeft,
      top: viewport.top + view.clientTop,
      right: viewport.left + view.clientLeft + view.clientWidth,
      bottom: viewport.top + view.clientTop + view.clientHeight,
    };
    const path = clipLine(current, { x, y }, bounds);
    current.x = x;
    current.y = y;
    if (!path) return;
    const [from, to] = path;
    const before = current.marks.size;
    for (const page of view.querySelectorAll<HTMLElement>(".pdf-page")) {
      const visible = intersection(page.getBoundingClientRect(), bounds);
      if (!visible || !touchesBox(from, to, visible)) continue;
      for (const mark of page.querySelectorAll<HTMLElement>(
        ".pdf-marks [data-mark]",
      )) {
        const id = mark.dataset.mark!;
        if (current.marks.has(id)) continue;
        if (mark.dataset.style === "ink") {
          const line = mark.querySelector("polyline");
          if (line && inkTouched(from, to, line, visible))
            current.marks.add(id);
        } else {
          const box = intersection(markBox(mark), visible);
          if (box && touchesBox(from, to, box)) current.marks.add(id);
        }
      }
    }
    if (before !== current.marks.size) setPreview(new Set(current.marks));
  }
  function cancel() {
    const current = stroke.current;
    if (!current) return;
    stroke.current = null;
    delete current.view.dataset.eraserStroke;
    if (current.view.hasPointerCapture(current.pointer))
      current.view.releasePointerCapture(current.pointer);
    setPreview(new Set());
  }
  function cancelled(e: PointerEvent<HTMLDivElement>) {
    if (stroke.current?.pointer === e.pointerId) cancel();
  }
  const handlers = active
    ? {
        onPointerDownCapture(e: PointerEvent<HTMLDivElement>) {
          if (
            stroke.current ||
            e.button !== 0 ||
            e.ctrlKey ||
            !e.isPrimary ||
            !(e.target as Element).closest(".pdf-page")
          )
            return;
          e.preventDefault();
          e.stopPropagation();
          const current = {
            pointer: e.pointerId,
            view: e.currentTarget,
            x: e.clientX,
            y: e.clientY,
            marks: new Set<string>(),
          };
          stroke.current = current;
          e.currentTarget.dataset.eraserStroke = "true";
          e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture(e.pointerId);
          sample(e.currentTarget, current, e.clientX, e.clientY);
        },
        onPointerMoveCapture(e: PointerEvent<HTMLDivElement>) {
          const current = stroke.current;
          if (!current || current.pointer !== e.pointerId) return;
          e.stopPropagation();
          sample(e.currentTarget, current, e.clientX, e.clientY);
        },
        onPointerUpCapture(e: PointerEvent<HTMLDivElement>) {
          const current = stroke.current;
          if (!current || current.pointer !== e.pointerId) return;
          e.stopPropagation();
          sample(e.currentTarget, current, e.clientX, e.clientY);
          const targets = marks.filter((mark) => current.marks.has(mark.id));
          cancel();
          if (targets.length) erase(targets);
        },
        onPointerCancel: cancelled,
        onLostPointerCapture: cancelled,
      }
    : {};
  return { handlers, preview, cancel };
}
