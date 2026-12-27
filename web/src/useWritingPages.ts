import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { flushSync } from "react-dom";
import { pdfScrollLead, pdfWarmEdge } from "./pdfDocument";
import { usePdfPinch } from "./usePdfPinch";

const gap = 6;

function pageAt(tops: number[], y: number) {
  let low = 0,
    high = tops.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (tops[mid] <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

// Store offsets relative to a page, as in single-page builds. A document can
// change length on every compile. Never save a document-wide pixel offset.
export function useWritingPages(
  area: RefObject<HTMLDivElement>,
  doc: PDFDocumentProxy | undefined,
  storage: string,
) {
  const [saved] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(storage) || "{}") || {};
    } catch {
      return {};
    }
  });
  const [zoom, Z] = useState<number>(saved.zoom || 1);
  const [rotate, R] = useState<number>(saved.rotate || 0);
  const [single, setSingle] = useState(saved.single === true);
  const [width, W] = useState(0);
  const [span, setSpan] = useState({
    first: 0,
    last: 0,
    page: saved.page || 1,
  });
  const scroll = useRef({
    page: saved.page || 1,
    x: saved.x || 0,
    y: saved.y || 0,
  });
  const [sizes, measure] = useState<Map<number, number>>(() => new Map());
  const onSize = useCallback((n: number, ratio: number) => {
    // Ordinary TeX output uses a single page format. Avoid rebuilding the
    // index and disturbing live scrolling for every matching sheet.
    measure((old) =>
      (old.get(n) ?? old.get(1)) === ratio ? old : new Map(old).set(n, ratio),
    );
  }, []);
  const pageWidth = Math.max(1, width - 4) * zoom;
  const layout = useMemo(() => {
    if (!doc || !width || !sizes.has(1)) return;
    const tops: number[] = [],
      heights: number[] = [];
    let height = 0;
    const fallback = sizes.get(1)!;
    for (let n = 1; n <= doc.numPages; n++) {
      const ratio = sizes.get(n) ?? fallback;
      const h = pageWidth * (rotate % 180 ? 1 / ratio : ratio);
      tops.push(single ? 0 : height);
      heights.push(h);
      height += h + gap;
    }
    return { tops, heights, height: height - gap, single };
  }, [doc, rotate, width, pageWidth, sizes, single]);

  const pinchCommit = useRef(false);
  const pinching = usePdfPinch(area, doc, zoom, 0.4, (value) => {
    if (value === zoom) return;
    // The shared pinch handler has already anchored the sheet at the cursor.
    pinchCommit.current = true;
    Z(value);
  });
  const previous = useRef<typeof layout>(undefined);
  const selectedTop = useRef<number | undefined>(undefined);
  // Keep the unrounded page offset across successive splitter frames.
  // A real scroll or explicit navigation invalidates the stored position.
  const restoredTop = useRef<number | undefined>(undefined);
  const travel = useRef(0);
  const coast = useRef(0);
  useLayoutEffect(() => () => {
    window.clearTimeout(coast.current);
    travel.current = 0;
  }, [doc, single]);
  const sample = useCallback(
    (requested?: number) => {
      const el = area.current;
      if (!el?.clientHeight || !el.clientWidth || !layout || pinching.current)
        return;
      const { tops } = layout;
      const top = el.scrollTop;
      const anchored = !requested && restoredTop.current === top;
      if (!anchored) restoredTop.current = undefined;
      if (layout.single) {
        const n = Math.min(
          tops.length,
          Math.max(1, requested ?? scroll.current.page),
        );
        scroll.current = { page: n, x: el.scrollLeft, y: anchored ? scroll.current.y : top };
        selectedTop.current = undefined;
        setSpan((old) =>
          old.page === n && old.first === n - 1 && old.last === n - 1
            ? old
            : { first: n - 1, last: n - 1, page: n },
        );
        return;
      }
      const start = pageAt(tops, top),
        end = pageAt(tops, top + el.clientHeight - 1);
      const delta = anchored ? 0 : top - (tops[scroll.current.page - 1] + scroll.current.y);
      if (requested || delta) {
        const lead = requested ? 0 : pdfScrollLead(delta, el.clientHeight);
        travel.current = lead ? Math.max(lead, travel.current) : 0;
        window.clearTimeout(coast.current);
        if (travel.current) coast.current = window.setTimeout(() => {
          travel.current = 0;
          latest.current.sample();
        }, 300);
      }
      const above = top - tops[start];
      const below = tops[end] + layout.heights[end] + gap - top - el.clientHeight;
      const heightAt = (i: number) => layout.heights[i] + gap;
      // Compiled previews always keep one neighbour for source jumps.
      const first = pdfWarmEdge(start, -1, tops.length, above,
        Math.max(above + 1, travel.current), pageWidth, heightAt);
      const last = pdfWarmEdge(end, 1, tops.length, below,
        Math.max(below + 1, travel.current), pageWidth, heightAt);
      // A jump near the end may clamp several different pages to the same
      // position. Keep the requested number until the reader actually moves.
      if (requested) selectedTop.current = top;
      else if (selectedTop.current !== top) selectedTop.current = undefined;
      const n =
        requested ??
        (selectedTop.current === top ? scroll.current.page : undefined) ??
        (el.scrollHeight > el.clientHeight &&
        top + el.clientHeight >= el.scrollHeight - 1
          ? tops.length
          : pageAt(
              tops,
              top +
                Math.min(0.3 * el.clientHeight, layout.heights[start] * 0.45),
            ) + 1);
      scroll.current = { page: n, x: el.scrollLeft,
        y: anchored && n === scroll.current.page ? scroll.current.y : top - tops[n - 1] };
      setSpan((old) =>
        old.page === n && old.first === first && old.last === last
          ? old
          : { first, last, page: n },
      );
    },
    [area, layout, pinching, pageWidth],
  );

  // Measure only sheets that enter the render window. If an appendix uses
  // another paper size, keep the same point on the current page stationary.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !layout) return;
    const old = previous.current;
    previous.current = layout;
    if (pinchCommit.current) {
      pinchCommit.current = false;
      restoredTop.current = undefined;
      el.style.removeProperty("--pdf-pinch");
      sample();
    } else if (!pinching.current) {
      const { page, x, y } = scroll.current;
      const i = Math.max(0, Math.min(layout.tops.length, page) - 1);
      const scale = old?.heights[i] ? layout.heights[i] / old.heights[i] : 1;
      // The next page can already be current while its top is below the
      // viewport. A single sheet cannot have a negative local offset.
      const offset = i === page - 1 ? y * scale : 0;
      const within = single ? Math.max(0, offset) : offset;
      const target = layout.tops[i] + within;
      el.scrollTop = target;
      el.scrollLeft = x;
      sample(i + 1);
      if (Math.abs(el.scrollTop - target) <= 1) {
        restoredTop.current = el.scrollTop;
        scroll.current.y = within;
      }
    }
  }, [area, layout, pinching, sample, single]);

  const latest = useRef({ layout, sample, width });
  useLayoutEffect(() => {
    latest.current = { layout, sample, width };
  });
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !doc) return;
    const resize = () => {
      if (!el.clientWidth) return;
      W(el.clientWidth);
      // A width change is anchored in the layout effect above.
      if (el.clientWidth === latest.current.width) latest.current.sample();
    };
    resize();
    const observer = new ResizeObserver(() => {
      // Re-anchor before Chromium presents the new pane width.
      if (el.clientWidth && el.clientWidth !== latest.current.width) flushSync(resize);
      else resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [doc, area]);
  const jump = useCallback(
    (page: number) => {
      const el = area.current;
      const { layout, sample } = latest.current;
      if (!Number.isFinite(page)) return;
      const n = Math.min(
        layout?.tops.length ?? Infinity,
        Math.max(1, Math.round(page)),
      );
      scroll.current = { page: n, x: 0, y: 0 };
      if (!layout || !el) return;
      el.scrollLeft = 0;
      el.scrollTop = layout.tops[n - 1];
      sample(n);
    },
    [area],
  );

  useEffect(() => {
    let timer: number;
    const el = area.current;
    const save = () => {
      clearTimeout(timer);
      try {
        localStorage.setItem(
          storage,
          JSON.stringify({ zoom, rotate, single, ...scroll.current }),
        );
      } catch {}
    };
    const defer = () => {
      clearTimeout(timer);
      timer = window.setTimeout(save, 200);
    };
    // Switching modes or turning a single page may leave scrollTop at zero.
    if (doc) defer();
    el?.addEventListener("scroll", defer);
    window.addEventListener("pagehide", save);
    const flush = () => {
      if (document.hidden) save();
    };
    document.addEventListener("visibilitychange", flush);
    return () => {
      el?.removeEventListener("scroll", defer);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", flush);
      save();
    };
  }, [area, doc, zoom, rotate, storage, single, single ? span.page : 0]);
  const pages = layout
    ? Array.from(
        { length: span.last - span.first + 1 },
        (_, i) => i + span.first,
      ).filter((i) => i < layout.tops.length)
    : [];
  return {
    pages:
      single && layout
        ? [Math.min(layout.heights.length, span.page) - 1]
        : pages,
    height: single
      ? (layout?.heights[span.page - 1] ?? layout?.heights[0])
      : layout?.height,
    single,
    setSingle,
    page: span.page,
    pageWidth,
    layout,
    zoom,
    Z,
    rotate,
    R,
    jump,
    sample,
    pinching,
    onSize,
    measure,
  };
}
