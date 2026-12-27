import { FilePreview } from "./FilePreview";
import { FileTitle, type FilePdfProps } from "./FilePdf";
import { useReaderPosition } from "./readerPosition";
import { cropPng, usePdfChat } from "./pdfChat";
import { contentLanguage, fileChatAction, selectedText, useDesk } from "./workspaceUI";
import { copyAction, pageCopyActions } from "./MenuOptions";
import { usePdfRasterWidth } from "./usePdfRasterWidth";
import { papers, type Paper, useAppearance, useFileSurface, usePdfSurface } from "./appearance";
import { t as tr, versionLabel } from "./locale";
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import * as pdfjs from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import { pdfFrame, publishPdfFrame, pdfPixelRatio, pdfScrollLead, pdfWarmEdge, acquireSourceFile, projectRevision } from "./pdfDocument";
import { leaveProject, returnToProject, rememberPage, takeProjectText, peekSurfaceText, takeSurface, type PageText } from "./pdfHandoff";
import { usePdfPinch } from "./usePdfPinch";
import { turnPdfPage } from "./PaneHandoff";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import katex from "katex";
import "katex/dist/katex.min.css";
import "./reader.css";
import { replacePdfText, usePdfTextSelection } from "./pdfTextSelection";
import "./literature.css";
import "./pdf-reader.css";
import { PdfToolbar, ReaderOptions, type ToolbarAction } from "./PdfToolbar";
import { eraserCursor, usePdfEraser } from "./usePdfEraser";
import { referenceAt } from "./pdfReferences";
import { queueExcerpt } from "./ReadingNotes";
import { opticalText, readingOutline, type ReadingNavigation } from "./pdfNavigation";
import { useReferencePreview } from "./PdfReferencePreview";
import {
  Palette,
  PdfNavigator,
  documentLocation,
  pens,
  type OutlineItem,
  type PdfMark,
  type PdfTool,
  type Pen,
} from "./PdfMarkup";
import { api, Button, Empty, ErrorLine, Field, Modal, useLoad } from "./shared";
import {
  ArrowLeft,
  ArrowRight,
  X,
  ScrollText,
  Download,
  ExternalLink,
  Ellipsis,
  Eraser,
  Trash2,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
  Highlighter,
  Link2,
  Image as ImageIcon,
  MessageSquare,
  Minus,
  Plus,
  RotateCw,
  Scan,
  Search,
  StickyNote,
  ChevronUp,
  ChevronDown,
  PanelLeft,
  MoveHorizontal,
  File,
  Undo2,
  ZoomIn,
  ZoomOut,
  ALargeSmall,
} from "lucide-react";
const md = new MarkdownIt({ html: false, breaks: false });
const fileUrl = (id: string) => "/api/v1/assets/" + id + "/file";
const noAnnotations: readonly PdfMark[] = [];
export { smallLimit as pdfPreviewLimit } from "./pdfDocument";

// Start on pointer-down, before click. The mounted reader shares this loading
// task. A cancelled gesture follows the normal bounded idle eviction path.
export function prepareLibraryPdf(asset: string, page = 0, size?: number) {
  preparePdf(fileUrl(asset), page, true, size);
}
export function prepareProjectPdf(url: string, size?: number, original?: ArrayBuffer) {
  return preparePdf(url, 0, false, size, original);
}
function loadGlyphs(page: pdfjs.PDFPageProxy) {
  return Promise.allSettled([page.getTextContent()]).then(([text]) => text);
}
function paintPage(page: pdfjs.PDFPageProxy, view: pdfjs.PageViewport, canvas: HTMLCanvasElement, ratio: number) {
  return page.render({
    canvas, viewport: view,
    transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
  });
}
// Prefer an exact, verified handoff. Otherwise use the last pane width to
// overlap first-page painting with the workspace mount. Recheck the actual
// size before adopting it, including when the user has changed displays.
let projectWidth = 0;
let libraryView: { width: number; rotation: number } | undefined;
function startFirstPage(page: pdfjs.PDFPageProxy, revision?: string, width = projectWidth, turn = 0) {
  if (!width) return;
  const rotation = (page.rotate + turn) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  const view = page.getViewport({ scale: width / base.width, rotation });
  const ratio = pdfPixelRatio(view);
  const w = Math.round(view.width * ratio), h = Math.round(view.height * ratio);
  if (w * h > 8_000_000) return;
  const recent = revision ? returnToProject(revision, view, w, h) : undefined;
  const bitmap = recent || pdfFrame(w, h);
  const task = recent ? undefined : paintPage(page, view, bitmap, ratio);
  let failed = false;
  let cancelled = false;
  void task?.promise.catch(() => { failed = true; });
  const cancel = () => {
    cancelled = true;
    task?.cancel();
    bitmap.width = bitmap.height = 0;
  };
  return {
    cancel,
    text(result: Promise<PageText>) {
      return result.then(text => !cancelled && text.status === "fulfilled"
        ? drawTextLayer(view, text.value) : undefined).catch(() => undefined);
    },
    take(target: pdfjs.PageViewport, width: number, height: number) {
      if (!failed && view.scale === target.scale && view.rotation === target.rotation &&
          w === width && h === height) return { bitmap, task };
      cancel();
    },
  };
}
// Keep at most one unconsumed text stream for a navigation gesture. It is
// discarded with the existing reservation, even when the gesture is cancelled.
let prepared: {
  url: string; page: number;
  first?: { doc: pdfjs.PDFDocumentProxy; aspect: number };
  glyphs?: { page: pdfjs.PDFPageProxy; result: Promise<PageText> };
  links?: ReturnType<pdfjs.PDFPageProxy["getAnnotations"]>;
  paint?: ReturnType<typeof startFirstPage>;
  text?: Promise<HTMLDivElement | undefined>;
} | undefined;
function preparePdf(url: string, page: number, keepWarm: boolean, size?: number, original?: ArrayBuffer) {
  if (prepared?.url === url && prepared.page === page) return;
  const source = acquireSourceFile(url, keepWarm, size, original);
  const ticket: NonNullable<typeof prepared> = { url, page };
  prepared = ticket;
  const started = source.file.promise.then(async (doc) => {
    if (prepared !== ticket) return;
    const target = page > 0 && page < doc.numPages ? page + 1 : 1;
    const requested = doc.getPage(target);
    if (target !== 1) void doc.getPage(1).catch(() => {});
    const visible = await requested;
    if (prepared !== ticket || document.hidden) return;
    if (target === 1) {
      const first = visible.getViewport({ scale: 1 });
      ticket.first = { doc, aspect: first.height / first.width };
    }
    // Queue text before the potentially long operator list, without
    // awaiting it. The reader adopts only an exact viewport match.
    const project = !keepWarm && target === 1 && url.startsWith("/api/v1/research-space/");
    const revision = project ? projectRevision(doc) : undefined;
    const text = keepWarm ? peekSurfaceText(visible) : takeProjectText(revision);
    ticket.glyphs = { page: visible, result: text ? Promise.resolve(text) : loadGlyphs(visible) };
    if (project) ticket.paint = startFirstPage(visible, revision);
    else if (keepWarm && !text && libraryView)
      ticket.paint = startFirstPage(visible, undefined, libraryView.width, libraryView.rotation);
    ticket.text = ticket.paint?.text(ticket.glyphs.result);
    ticket.links = visible.getAnnotations({ intent: "display" }).catch(() => []);
  }).catch(() => {});
  // Reserve the requested document until the tab has had a chance to mount.
  // Releasing immediately could evict it when the old tab joined the idle LRU.
  reservePreview(() => {
    ticket.paint?.cancel();
    if (prepared === ticket) prepared = undefined;
    source.release();
  });
  return started;
}
let endPreview: (() => void) | undefined;
function reservePreview(release: () => void) {
  endPreview?.();
  const timeout = setTimeout(() => endPreview?.(), 500);
  endPreview = () => {
    clearTimeout(timeout);
    endPreview = undefined;
    release();
  };
}
function clamp(n: number) {
  return Math.max(0, Math.min(1, n));
}
// A pane keeps its crop for exactly as long as it retains this selection.
const previews = new WeakMap<object, string>();
function capturePreview(source: HTMLCanvasElement | HTMLImageElement, r: number[], anchor: any) {
  const png = cropPng(source, r);
  if (png) previews.set(anchor, png);
}
function canonical(v: any, r: number[], inverse = false) {
  const [x0, y0, x1, y1] = v.viewBox;
  function point(x: number, y: number) {
    if (inverse) {
      const [a, b] = v.convertToViewportPoint(
        x0 + x * (x1 - x0),
        y1 - y * (y1 - y0),
      );
      return [clamp(a / v.width), clamp(b / v.height)];
    }
    const [a, b] = v.convertToPdfPoint(x * v.width, y * v.height);
    return [clamp((a - x0) / (x1 - x0)), clamp((y1 - b) / (y1 - y0))];
  }
  const a = point(r[0], r[1]),
    b = point(r[2], r[3]);
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
  ];
}
// Build detached text while PDF.js paints. Resize and rotation still swap
// the old pixels and hit targets together.
// Native glyphs must remain selectable even when annotations arrive later.
async function drawTextLayer(view: pdfjs.PageViewport, content: TextContent) {
  const container = document.createElement("div");
  container.className = "textLayer";
  const text = new pdfjs.TextLayer({ textContentSource: content, container, viewport: view });
  await text.render();
  return container;
}
// A figure shared by two pages can be promoted by PDF.js from its local
// decode. Give the next page one short handoff before dropping operators.
// Never hold canvases here, or queue cleanup for every page in a long scroll.
const retiring = new WeakMap<pdfjs.PDFDocumentProxy, {
  page: pdfjs.PDFPageProxy;
  timer: number;
}>();
function retirePage(doc: pdfjs.PDFDocumentProxy, page: pdfjs.PDFPageProxy) {
  // Only referenced images qualify for PDF.js's cross-page image cache.
  // A text page mustn't displace a large reusable figure during a fast jump.
  let imageBytes = 0;
  for (const [, image] of page.objs) {
    if (image?.ref) imageBytes += image.dataLen || 0;
  }
  if (document.hidden || imageBytes < 1024 ** 2 || imageBytes > 24 * 1024 ** 2) {
    page.cleanup();
    return;
  }
  const previous = retiring.get(doc);
  if (previous) {
    clearTimeout(previous.timer);
    if (previous.page !== page) previous.page.cleanup();
  }
  const timer = window.setTimeout(() => {
    retiring.delete(doc);
    page.cleanup();
  }, 400);
  retiring.set(doc, {page, timer});
}
function PdfPage({
  doc,
  libraryPage,
  number,
  width,
  rasterWidth,
  zoom,
  rotation,
  region,
  onPick,
  focus,
  selection,
  openSelectionMenu,
  asset,
  labels,
  linkJump,
  onPageRatio,
  references,
  navigation,
  tool,
  savedMarks,
  onMarkup,
  erasingMarks,
  noteAction,
}: any) {
  const host = useRef<HTMLDivElement>(null),
    cv = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null),
    gesture = useRef<{
      x: number;
      y: number;
      moved: boolean;
      id: number;
      points: number[][];
    } | null>(null);
  const [draftShape, drawDraft] = useState<number[][]>([]);
  const drawing =
    region ||
    tool === "ink" ||
    tool === "note" ||
    tool === "text" ||
    tool === "eraser";
  const [hoverLink, setHoverLink] = useState<string | null>(null);
  const [error, E] = useState("");
  // Glyphs are independent of zoom and rotation. Keep only this mounted
  // page's request and share it across consecutive divider/zoom renders.
  const glyphs = useRef<{ page: pdfjs.PDFPageProxy; result: Promise<PageText> } | null>(null);
  // Keep the displayed page and its hit targets together until the next frame is ready.
  const [frame, setFrame] = useState<{
    page: pdfjs.PDFPageProxy;
    view: pdfjs.PageViewport;
    bitmap: HTMLCanvasElement;
    native?: HTMLDivElement;
    textResult: PageText;
    links: any[];
    awaitingLinks?: boolean;
  } | null>(null);
  const [lateLinks, setLateLinks] = useState<{view: pdfjs.PageViewport; links: any[]}>();
  const [paint, present] = useState<{ frame: typeof frame; text: HTMLElement } | null>(null);
  const displayed = useRef<typeof paint>(null);
  const ready = !!paint;
  const viewport = paint?.frame.view;
  const size = viewport ? [viewport.width, viewport.height] : [rasterWidth, rasterWidth * 1.3];
  const late = lateLinks && lateLinks.view === viewport ? lateLinks.links : undefined;
  const links = late ?? paint?.frame.links ?? [];
  usePdfTextSelection(host, ready && !drawing);
  useEffect(() => {
    const owner = host.current;
    const desk = !libraryPage && owner?.closest('main[data-page="research"]');
    return () => {
      const canvas = cv.current;
      if (!canvas || !owner?.contains(canvas)) return;
      const view = displayed.current?.frame.view;
      const revision = desk && !desk.isConnected &&
        displayed.current?.frame.page.pageNumber === 1 && projectRevision(doc);
      if (revision && view && leaveProject(canvas, revision, view, displayed.current.frame.textResult)) return;
      canvas.width = canvas.height = 0;
    };
  }, []);
  // Drop page-local image decoders and drawing operators when a page
  // leaves the render window. PDF.js defers cleanup for in-flight renders.
  const sourcePage = frame?.page;
  useEffect(() => {
    if (!sourcePage) return;
    const pending = retiring.get(doc);
    if (pending?.page === sourcePage) {
      clearTimeout(pending.timer);
      retiring.delete(doc);
    }
    return () => retirePage(doc, sourcePage);
  }, [sourcePage, doc]);
  const rows = navigation?.ocr[number];
  const optical = navigation?.optical_pages?.includes(number) ?? false;
  // A late navigation response can contain empty OCR or duplicate the
  // embedded text. Replacing an identical text layer loses the selection.
  const ocrRows = useMemo(() => {
    if (!rows?.length || !frame) return;
    if (!optical && frame.textResult.status === "fulfilled" &&
        frame.textResult.value.items.some((item) => "str" in item && item.str.trim())) return;
    return rows;
  }, [frame, rows, optical]);
  useLayoutEffect(() => {
    let alive = true;
    let render: pdfjs.RenderTask | undefined;
    let scratch: HTMLCanvasElement | undefined;
    (async () => {
      const page: pdfjs.PDFPageProxy = await doc.getPage(number + 1);
      if (!alive) return;
      const rot = (page.rotate + rotation) % 360;
      const base = page.getViewport({ scale: 1, rotation: rot });
      const view = page.getViewport({
        scale: rasterWidth / base.width,
        rotation: rot,
      });
      onPageRatio(
        number,
        rotation % 180 ? base.width / base.height : base.height / base.width,
      );
      const ratio = pdfPixelRatio(view);
      if (!host.current) return;
      const w = Math.round(view.width * ratio), h = Math.round(view.height * ratio);
      let bitmap: HTMLCanvasElement;
      const ticket = prepared?.glyphs?.page === page ? prepared : undefined;
      let restored = false;
      let stagedText: Promise<HTMLDivElement | undefined> | undefined;
      if (!cv.current) {
        // This imperatively owned surface can move from the old pane without
        // copying a full Retina page or retaining a React tree.
        const reused = libraryPage ? takeSurface(page, view, w, h) : null;
        if (reused) ticket?.paint?.cancel();
        const early = reused ? undefined : ticket?.paint?.take(view, w, h);
        if (early && !rows?.length) stagedText = ticket.text;
        if (ticket) ticket.paint = undefined;
        restored = !!early && !early.task;
        render = early?.task;
        bitmap = reused?.bitmap ?? early?.bitmap ?? pdfFrame(w, h);
        bitmap.style.cssText = "visibility:hidden";
        bitmap.style.width = view.width + "px";
        bitmap.style.height = view.height + "px";
        if (reused) {
          if (ticket) endPreview?.();
          host.current.prepend(bitmap);
          cv.current = bitmap;
          glyphs.current = { page, result: Promise.resolve(reused.textResult) };
          setFrame(reused);
          return;
        }
      } else bitmap = pdfFrame(w, h);
      scratch = bitmap;
      if (!restored) render ??= paintPage(page, view, bitmap, ratio);
      // The mounted reader owns its own lease now. Release the temporary one
      // so a quick switch to code doesn't pin the previous PDF for 500 ms.
      if (ticket) endPreview?.();
      // Fetch glyphs during rasterization. A malformed text stream should
      // still leave the image and PDF links usable.
      if (glyphs.current?.page !== page) {
        glyphs.current = ticket?.glyphs ?? { page, result: loadGlyphs(page) };
      }
      // The native text stream is independent of rasterization. Use the
      // existing OCR path when present and tolerate damaged native streams.
      const nativeText = stagedText ?? glyphs.current.result.then(text =>
        alive && !rows?.length && text.status === "fulfilled"
          ? drawTextLayer(view, text.value) : undefined
      ).catch(() => undefined);
      // A slow text stream or link index must not hold the first pixels.
      // Never expose a partly rendered scratch canvas or replace an existing
      // selection during zoom. Keep aria-busy until hit testing is ready.
      const pixels = Promise.resolve(render?.promise).then(() => {
        if (!alive || !host.current) return;
        // Adopt the completed first frame directly, without copying its
        // bitmap or switching font sets during an in-flight render.
        if (!cv.current) {
          host.current.prepend(bitmap);
          cv.current = bitmap;
          scratch = undefined;
        }
        if (displayed.current || cv.current !== bitmap ||
            !host.current?.contains(bitmap)) return;
        host.current.style.setProperty("--pdf-first-height", view.height + "px");
        bitmap.style.visibility = "visible";
      });
      // On the first project page the link stream may trail both ink and
      // text. Enable selection immediately, then attach links to that exact
      // viewport. On a resize keep the old text and links together.
      let resolvedLinks: any[] | undefined;
      const linkTask = (ticket?.links ?? page.getAnnotations({ intent: "display" }))
        .then(annotations => annotations
          .filter(a => a.subtype === "Link" && a.rect && (a.dest || /^https?:/.test(a.url || "")))
          .map(a => ({ ...a, box: view.convertToViewportRectangle(a.rect) })))
        .catch(() => [])
        .then(links => { resolvedLinks = links; });
      const [, textResult, native] = await Promise.all([
        pixels,
        glyphs.current.result,
        nativeText,
        libraryPage || displayed.current ? linkTask : undefined,
      ]);
      if (textResult.status === "rejected" && glyphs.current?.page === page) glyphs.current = null;
      if (!alive) return;
      const next = { page, view, bitmap, links: resolvedLinks ?? [],
        awaitingLinks: !resolvedLinks, textResult, native };
      if (!resolvedLinks) void linkTask.then(() => {
        if (alive) setLateLinks({ view, links: resolvedLinks });
      });
      const commit = () => {
        setFrame(next);
        if (native && !rows?.length) {
          E("");
          present({ frame: next, text: native });
        }
      };
      // A user-selected first page already has its glyphs laid out. Commit
      // them before the compositor reveals the page. Other pages, OCR and
      // repaints keep their ordinary scheduling, including on scroll.
      if (ticket && !libraryPage && native && !displayed.current && !document.hidden)
        flushSync(commit);
      else commit();
      scratch = undefined; // The committed frame releases its bitmap after painting.
    })().catch((e) => {
      if (alive) E(e.message);
    }).finally(() => {
      if (scratch) scratch.width = scratch.height = 0;
    });
    return () => {
      alive = false;
      render?.cancel();
    };
  }, [doc, number, rasterWidth, rotation, onPageRatio, libraryPage]);
  useLayoutEffect(() => {
    if (!frame) return;
    let alive = true;
    // A committed text layer is consumed by replacePdfText. A subsequent
    // change of OCR source must build a new layer rather than reuse that node.
    if (!ocrRows && frame.native && displayed.current?.frame !== frame) {
      if (paint?.frame === frame) return;
      E("");
      present({frame, text: frame.native});
      return;
    }
    (async () => {
      try {
        let content: TextContent;
        if (ocrRows) content = opticalText(frame.page, ocrRows);
        else if (frame.textResult.status === "fulfilled") content = frame.textResult.value;
        else throw frame.textResult.reason;
        const text = await drawTextLayer(frame.view, content);
        if (alive) { E(""); present({ frame, text }); }
      } catch (e) {
        if (!alive) return;
        E(e.message);
        if (displayed.current?.frame !== frame)
          present({ frame, text: document.createElement("div") });
      }
    })();
    return () => {
      // The single glyph batch is already in memory. Let PDF.js finish
      // its queued read into the detached layer. cancel() clears the
      // reader before that callback runs. Only a live page may publish it.
      alive = false;
    };
  }, [frame, ocrRows]);
  // Publish pixels and glyphs in the same commit as the page dimensions.
  // Otherwise one frame can hit-test the new text at the old scale.
  useLayoutEffect(() => {
    if (!paint || displayed.current === paint) return;
    const { frame: next, text } = paint;
    const { view, bitmap } = next;
    const surface = cv.current;
    const live = layer.current;
    if (displayed.current?.frame !== next) {
      publishPdfFrame(surface, bitmap);
      surface.style.width = view.width + "px";
      surface.style.height = view.height + "px";
      surface.style.visibility = "visible";
      if (libraryPage) rememberPage(surface, next);
      host.current.style.setProperty("--total-scale-factor", String(view.scale * view.userUnit));
      host.current.style.setProperty("--scale-factor", String(view.scale));
    }
    live.style.cssText = text.style.cssText;
    live.dataset.mainRotation = text.dataset.mainRotation || "0";
    replacePdfText(live, text, displayed.current?.frame.page === next.page);
    displayed.current = paint;
  }, [paint]);
  const marks =
    viewport && focus?.pdf_page_index === number
      ? (focus.rects || []).map((r) =>
          focus.coordinates === "pdf-normalized"
            ? canonical(viewport, r, true)
            : r,
        )
      : [];
  function relative(x: number, y: number) {
    const b = host.current.getBoundingClientRect();
    return [clamp((x - b.left) / b.width), clamp((y - b.top) / b.height)];
  }
  function linkAt(x: number, y: number) {
    const rect = host.current.getBoundingClientRect();
    x = ((x - rect.left) * size[0]) / rect.width;
    y = ((y - rect.top) * size[1]) / rect.height;
    return links.find(
      ({ box: [x1, y1, x2, y2] }) =>
        Math.min(x1, x2) <= x &&
        x <= Math.max(x1, x2) &&
        Math.min(y1, y2) <= y &&
        y <= Math.max(y1, y2),
    );
  }
  function follow(link: any) {
    if (link.dest) linkJump(link);
    else window.open(link.url, "_blank", "noopener,noreferrer");
  }
  // Scroll, selection and hover previews update independently of the link
  // geometry. Use the current navigation index when a cached button fires.
  const actions = useRef({ references, navigation, follow });
  useLayoutEffect(() => {
    actions.current = { references, navigation, follow };
  });
  const jumpLabel = tr("跳到文内引用");
  const linkButtons = useMemo(
    () => !drawing &&
        links.map((a) => (
          <button
            key={a.id}
            className="pdf-link-zone"
            data-hovered={a.id === hoverLink || undefined}
            data-pdf-dest={typeof a.dest === "string" ? a.dest : undefined}
            onFocus={(e) => {
              if (!a.dest || !e.currentTarget.matches(":focus-visible")) return;
              const r = e.currentTarget.getBoundingClientRect(),
                x = r.left + r.width / 2,
                y = r.bottom;
              actions.current.references.hover(
                referenceAt(a, x, y, actions.current.navigation, layer.current),
                x,
                y,
              );
            }}
            onBlur={() => actions.current.references.leave()}
            title={a.url || jumpLabel}
            style={{
              left: Math.min(a.box[0], a.box[2]),
              top: Math.min(a.box[1], a.box[3]),
              width: Math.abs(a.box[2] - a.box[0]),
              height: Math.abs(a.box[3] - a.box[1]),
            }}
            onClick={() => actions.current.follow(a)}
          />
        )),
    [drawing, links, hoverLink, jumpLabel],
  );
  useEffect(() => {
    gesture.current = null;
    drawDraft([]);
  }, [tool]);
  function picked(e: PointerEvent) {
    const start = gesture.current;
    if (!start || e.pointerId !== start.id) return;
    gesture.current = null;
    drawDraft([]);
    if (!viewport || (region && !ready)) return;
    const sel = window.getSelection();
    let display: number[][] = [],
      quote = "";
    let points: number[][] | undefined;
    if (tool === "ink") {
      const path = [...start.points, relative(e.clientX, e.clientY)];
      if (!start.moved || path.length < 2) return;
      points = path.map(([x, y]) =>
        canonical(viewport, [x, y, x, y]).slice(0, 2),
      );
      const xs = path.map((p) => p[0]),
        ys = path.map((p) => p[1]);
      display = [
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
      ];
    } else if (tool === "note" || tool === "text") {
      const [x, y] = relative(e.clientX, e.clientY);
      display = [[x, y, Math.min(1, x + 0.027), Math.min(1, y + 0.022)]];
    } else if (region) {
      const end = relative(e.clientX, e.clientY),
        a = relative(start.x, start.y);
      display = [
        [
          Math.min(a[0], end[0]),
          Math.min(a[1], end[1]),
          Math.max(a[0], end[0]),
          Math.max(a[1], end[1]),
        ],
      ];
      if (
        display[0][2] - display[0][0] < 0.004 ||
        display[0][3] - display[0][1] < 0.004
      )
        return;
    } else if (
      sel?.rangeCount &&
      layer.current.contains(sel.anchorNode) &&
      sel.toString().trim()
    ) {
      const range = sel.getRangeAt(0).cloneRange();
      if (!layer.current.contains(range.startContainer))
        range.setStart(layer.current, 0);
      if (!layer.current.contains(range.endContainer))
        range.setEnd(layer.current, layer.current.childNodes.length);
      quote = (!layer.current.contains(sel.focusNode) ? sel.toString() : range.toString()).trim();
      // Container rectangles can cover the entire PDF page. Store glyph runs only.
      const walker = document.createTreeWalker(
        layer.current,
        NodeFilter.SHOW_TEXT,
      );
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!range.intersectsNode(node) || !node.textContent?.trim()) continue;
        const run = document.createRange();
        run.selectNodeContents(node);
        if (node === range.startContainer)
          run.setStart(node, range.startOffset);
        if (node === range.endContainer) run.setEnd(node, range.endOffset);
        for (const r of run.getClientRects())
          if (r.width && r.height)
            display.push([
              ...relative(r.left, r.top),
              ...relative(r.right, r.bottom),
            ]);
      }
      if (!quote || !display.length) return;
    } else {
      if (
        !start.moved &&
        Math.hypot(start.x - e.clientX, start.y - e.clientY) < 4
      ) {
        const link = linkAt(e.clientX, e.clientY);
        const hit = referenceAt(
          link,
          e.clientX,
          e.clientY,
          navigation,
          layer.current,
        );
        if (link && !hit?.ranges && !(hit?.years?.length > 1)) follow(link);
        else if (hit) void references.follow(hit, e.clientX, e.clientY);
      }
      return;
    }
    if (!asset) return; // A project PDF supports native selection without a library record.
    const anchor = {
      asset_id: asset,
      pdf_page_index: number,
      quote,
      rects: display.map((r) => canonical(viewport, r)),
      coordinates: "pdf-normalized",
      ...(region ? { location: "region" } : {}),
      rotation,
      printed_page_label: labels?.[number],
      extractor: "PDF.js " + pdfjs.version,
    };
    if (region && cv.current) capturePreview(cv.current, display[0], anchor);
    if (tool !== "select" && tool !== "capture") onMarkup(anchor, tool, points);
    else onPick(anchor);
  }
  useEffect(() => {
    const cancel = () => {
      gesture.current = null;
      drawDraft([]);
    };
    document.addEventListener("pointerup", picked);
    document.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("pointerup", picked);
      document.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };
  });
  return (
    <div
      className={"pdf-page " + (drawing ? "region-mode" : "")}
      data-pdf-sheet=""
      aria-busy={!ready || (!!paint?.frame.awaitingLinks && !late)}
      ref={host}
      style={{
        width: size[0],
        height: viewport ? size[1] : `var(--pdf-first-height, ${size[1]}px)`,
        transformOrigin: "top left",
        transform: `scale(calc(var(--pdf-pinch, 1) * ${(width * zoom) / size[0]}))`,
      }}
      onContextMenu={(e) => {
        if (
          selection?.asset_id !== asset ||
          focus !== selection ||
          !marks.length
        )
          return;
        const [x, y] = relative(e.clientX, e.clientY);
        if (
          !marks.some(
            ([left, top, right, bottom]) =>
              x >= left && x <= right && y >= top && y <= bottom,
          )
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        openSelectionMenu(selection, e.clientX, e.clientY);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || e.ctrlKey || !e.isPrimary || (region && !ready))
          return;
        references.dismiss();
        gesture.current = {
          x: e.clientX,
          y: e.clientY,
          moved: false,
          id: e.pointerId,
          points: [relative(e.clientX, e.clientY)],
        };
        if (drawing) {
          host.current.setPointerCapture(e.pointerId);
          if (tool === "ink" || region) drawDraft(gesture.current.points);
        }
      }}
      data-link-hover={hoverLink || undefined}
      onPointerLeave={() => {
        setHoverLink(null);
        references.leave();
        if (gesture.current) gesture.current.moved = true;
      }}
      onPointerMove={(e) => {
        const start = gesture.current;
        if (start && Math.hypot(start.x - e.clientX, start.y - e.clientY) >= 4)
          start.moved = true;
        if (start && (tool === "ink" || region)) {
          const pt = relative(e.clientX, e.clientY);
          if (tool === "ink") {
            if (start.points.length < 11999) start.points.push(pt);
            drawDraft([...start.points]);
          } else drawDraft([start.points[0], pt]);
        }
        if (start || e.buttons || drawing || e.pointerType === "touch") {
          setHoverLink(null);
          return;
        }
        const link = linkAt(e.clientX, e.clientY);
        const hit = referenceAt(
          link,
          e.clientX,
          e.clientY,
          navigation,
          layer.current,
        );
        setHoverLink(link?.id || hit?.key || null);
        references.hover(hit, e.clientX, e.clientY);
      }}
    >
      {viewport && savedMarks.length > 0 && (
        <PdfMarks
          marks={savedMarks}
          viewport={viewport}
          tool={tool}
          preview={erasingMarks}
          noteAction={noteAction}
        />
      )}
      {!!draftShape.length && (
        <svg
          className="pdf-shape-preview"
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {tool === "ink" ? (
            <polyline
              points={draftShape.map((p) => p.join(",")).join(" ")}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          ) : (
            draftShape[1] && (
              <rect
                x={Math.min(draftShape[0][0], draftShape[1][0])}
                y={Math.min(draftShape[0][1], draftShape[1][1])}
                width={Math.abs(draftShape[1][0] - draftShape[0][0])}
                height={Math.abs(draftShape[1][1] - draftShape[0][1])}
                fill="transparent"
                stroke="currentColor"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            )
          )}
        </svg>
      )}
      <div className="textLayer" ref={layer} data-picked={(!!marks.length && focus === selection) || undefined} />
      {marks.map((r, i) => (
        <i
          className="highlight pdf-selection"
          key={i}
          style={{
            left: r[0] * 100 + "%",
            top: r[1] * 100 + "%",
            width: (r[2] - r[0]) * 100 + "%",
            height: (r[3] - r[1]) * 100 + "%",
          }}
        />
      ))}
      {linkButtons}
      {error && <ErrorLine text={error} />}
    </div>
  );
}
type NoteAction = (
  mark: PdfMark,
  origin?: HTMLElement,
  point?: { x: number; y: number },
) => void;

function PdfMarks({
  marks,
  viewport,
  tool,
  preview,
  noteAction,
}: {
  marks: PdfMark[];
  viewport: any;
  tool: PdfTool;
  preview: Set<string>;
  noteAction: NoteAction;
}) {
  return (
    <div
      className="pdf-marks"
      style={
        {
          "--mark-text-size": Math.max(8, 11 * viewport.scale) + "px",
          "--mark-note-size": Math.max(10, 12 * viewport.scale) + "px",
          "--mark-line": Math.max(1, 1.15 * viewport.scale) + "px",
        } as React.CSSProperties
      }
    >
      {marks.map((mark) => {
        const color = /^#[\da-f]{6}/i.test(mark.color)
          ? mark.color.slice(0, 7)
          : "#ecc64b";
        if (mark.style === "ink") {
          const coords = mark.points.map(([x, y]) =>
            canonical(viewport, [x, y, x, y], true).slice(0, 2).join(","),
          );
          return (
            <svg
              key={mark.id}
              data-mark={mark.id}
              data-style="ink"
              data-erasing={preview.has(mark.id) || undefined}
              aria-hidden="true"
              viewBox="0 0 1 1"
              preserveAspectRatio="none"
            >
              <polyline
                fill="none"
                stroke={color}
                points={coords.join(" ")}
                strokeWidth={Math.max(1, 1.15 * viewport.scale)}
                vectorEffect="non-scaling-stroke"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          );
        }
        const rects =
          mark.style === "text" || mark.style === "note"
            ? mark.rects.slice(0, 1)
            : mark.rects;
        return rects.map((r, i) => {
          const b =
            mark.coordinates === "pdf-normalized"
              ? canonical(viewport, r, true)
              : r;
          if (mark.style === "note")
            return (
              <button
                type="button"
                key={mark.id}
                className="pdf-mark pdf-note"
                data-mark={mark.id}
                data-style="note"
                data-interactive={tool === "select" || undefined}
                data-erasing={preview.has(mark.id) || undefined}
                tabIndex={tool === "select" ? 0 : -1}
                aria-label={tr("查看便签") + " · " + mark.body}
                title={mark.body || tr("便签批注")}
                style={
                  {
                    "--mark-color": color,
                    left: b[0] * 100 + "%",
                    top: b[1] * 100 + "%",
                  } as React.CSSProperties
                }
                onPointerDown={(e) => {
                  if (tool === "select") e.stopPropagation();
                }}
                onClick={(e) => {
                  if (tool === "select") {
                    e.stopPropagation();
                    noteAction(mark);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (tool === "select")
                    noteAction(mark, e.currentTarget, {
                      x: e.clientX,
                      y: e.clientY,
                    });
                }}
                onKeyDown={(e) => {
                  if (
                    tool === "select" &&
                    (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
                  ) {
                    e.preventDefault();
                    noteAction(mark, e.currentTarget);
                  }
                }}
              >
                <StickyNote />
              </button>
            );
          return (
            <span
              key={mark.id + ":" + i}
              className="pdf-mark"
              data-mark={mark.id}
              data-style={mark.style}
              aria-hidden="true"
              data-erasing={preview.has(mark.id) || undefined}
              style={
                {
                  "--mark-color": color,
                  left: b[0] * 100 + "%",
                  top: b[1] * 100 + "%",
                  width: (b[2] - b[0]) * 100 + "%",
                  height: (b[3] - b[1]) * 100 + "%",
                } as React.CSSProperties
              }
              data-rotation={viewport.rotation}
            >
              {mark.style === "text" ? mark.body : null}
            </span>
          );
        });
      })}
    </div>
  );
}
function FloatingReadingTools({
  children,
  onDismiss,
  pinned = false,
  open = false,
  pdf = false,
}: {
  children: React.ReactNode;
  onDismiss?: () => void;
  pinned?: boolean;
  open?: boolean;
  pdf?: boolean;
}) {
  const [revealed, setVisible] = useState(false);
  const visible = pinned || revealed || open;
  const host = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const id = useId();

  function hide() {
    host.current
      ?.querySelectorAll<HTMLDetailsElement>("details[open]")
      .forEach((menu) => {
        menu.open = false;
      });
    setVisible(false);
    onDismiss?.();
  }
  useEffect(() => {
    if (!visible) return;
    const outside = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) hide();
    };
    const movedAway = (event: PointerEvent) => {
      if (
        pinned ||
        event.pointerType === "touch" ||
        host.current?.contains(event.target as Node)
      )
        return;
      const focus = document.activeElement;
      if (
        focus &&
        host.current?.contains(focus) &&
        focus.matches("input,select,textarea")
      )
        return;
      hide();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("pointermove", movedAway, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("pointermove", movedAway);
    };
  }, [visible, pinned, onDismiss]);

  return (
    <div
      className="floating-reader-tools"
      ref={host}
      data-visible={visible}
      data-pdf={pdf || undefined}
      data-pinned={pinned || undefined}
      onPointerEnter={(e) => {
        if (e.pointerType !== "touch") setVisible(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "touch" || pinned) return;
        const focus = document.activeElement;
        if (
          focus &&
          host.current?.contains(focus) &&
          focus.matches("input,select,textarea,:focus-visible")
        )
          return;
        hide();
      }}
      onBlur={(e) => {
        if (
          !pinned &&
          !e.currentTarget.contains(e.relatedTarget as Node) &&
          !e.currentTarget.matches(":hover")
        )
          hide();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && visible && !e.defaultPrevented) {
          e.preventDefault();
          e.stopPropagation();
          if (!pinned) trigger.current?.focus({ preventScroll: true });
          hide();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        hidden={pinned}
        className="reading-tools-trigger"
        title={pdf ? undefined : tr("显示阅读工具")}
        aria-label={tr("显示阅读工具")}
        aria-expanded={visible}
        aria-controls={id}
        onClick={() => setVisible(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setVisible(true);
            requestAnimationFrame(() =>
              host.current
                ?.querySelector<HTMLElement>(
                  ".source-toolbar a,.source-toolbar button",
                )
                ?.focus(),
            );
          }
        }}
      />
      <div id={id} className="reading-tools-float" hidden={!visible}>
        {children}
      </div>
    </div>
  );
}

function PdfPageField({
  page,
  count,
  go,
}: {
  page: number;
  count: number;
  go: (n: number) => void;
}) {
  const [draft, edit] = useState<string | null>(null);
  function commit(value: string) {
    const n = Number(value.trim());
    if (
      /^\d+$/.test(value.trim()) &&
      Number.isInteger(n) &&
      n >= 1 &&
      n <= count &&
      n !== page + 1
    )
      go(n - 1);
    edit(null);
  }
  return (
    <label className="pdf-page-index">
      <input
        type="text"
        inputMode="numeric"
        data-pages={count}
        aria-label={tr("页码")}
        value={draft ?? String(page + 1)}
        onChange={(e) => edit(e.target.value)}
        onFocus={(e) => e.target.select()}
        onBlur={(e) => {
          if (draft !== null) commit(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            edit(null);
          }
        }}
      />
      <span>/ {count || "…"}</span>
    </label>
  );
}
// Research and manuscript PDFs use the same page layout, without importing
// project files into the library or requesting its annotation endpoints.
export function ProjectPdf({ url, title, size, bar, linkPage }: FilePdfProps) {
  const position = useReaderPosition();
  const focus = useMemo(() => linkPage?.page ? {pdf_page_index:linkPage.page-1} : undefined, [linkPage]);
  return (
    <div className="article-reader project-pdf" aria-label={title}>
      <PdfSource
        tab={{ filename: title, size }}
        bar={bar}
        closePane={bar?.close}
        sourceUrl={url}
        {...position}
        focus={focus}
        evidenceActions={[]}
      />
    </div>
  );
}

export function PdfSource({
  bar,
  sourceUrl,
  overlay,
  evidenceActions,
  ask,
  askSelection,
  insertExcerpt,
  savePdf,
  closePane,
  tab,
  getPos,
  setPos,
  onPick,
  focus,
  selection,
  editingNote,
  act,
  refresh,
}: any) {
  const desk = useDesk();
  const pos = getPos();
  const {paper, paperChoice, change: changeAppearance} = useAppearance();
  const surface = usePdfSurface(tab.filename);
  const color = desk.settings.pdfPenColor || "#ecc64b";
  const [tool, setTool] = useState<PdfTool>("select");
  const region = tool === "capture" || tool === "area";
  const [nav, setNav] = useState(""),
    [navSection, setNavSection] = useState("outline");
  const [markRevision, reloadMarks] = useState(0);
  const [compose, setCompose] = useState<{
    anchor: any;
    style: "text" | "note";
    body: string;
  } | null>(null);
  const inFlight = useRef(new Set<string>());
  const addedMarks = useRef<string[]>([]);
  const [noteId, setNoteId] = useState("");
  const [hiddenMarks, setHiddenMarks] = useState<Set<string>>(() => new Set());
  const currentPick = useRef(selection);
  currentPick.current = selection;
  const [annotations, markError] = useLoad(
    () => overlay ? api(overlay + "/sources/" + tab.asset + "/marks") : sourceUrl
      ? Promise.resolve(noAnnotations)
      : api("literature/assets/" + tab.asset + "/annotations"),
    [tab.asset, sourceUrl, markRevision],
    noAnnotations,
  );
  useEffect(() => {
    const present = new Set(
      (annotations || []).map((mark: PdfMark) => mark.id),
    );
    setHiddenMarks((old) => {
      const next = new Set([...old].filter((id) => present.has(id)));
      return next.size === old.size ? old : next;
    });
  }, [annotations]);
  const saved: PdfMark[] = useMemo(() => (annotations || []).filter(
    (m: PdfMark) => m.asset_id === tab.asset && !hiddenMarks.has(m.id),
  ), [annotations, tab.asset, hiddenMarks]);
  const marksByPage = useMemo(() => {
    const pages = new Map<number, PdfMark[]>();
    for (const mark of saved) {
      const marks = pages.get(mark.pdf_page_index);
      if (marks) marks.push(mark);
      else pages.set(mark.pdf_page_index, [mark]);
    }
    return pages;
  }, [saved]);
  const note = saved.find((m) => m.id === noteId);
  const eraser = usePdfEraser(tool === "eraser", saved, removeMarks);
  const lastAdded = saved.find((m) => m.id === addedMarks.current.at(-1));
  useEffect(() => {
    const changed = (e: CustomEvent<string>) => {
      if (e.detail === tab.asset) reloadMarks((n) => n + 1);
    };
    window.addEventListener("atlas:pdf-marks", changed);
    return () => window.removeEventListener("atlas:pdf-marks", changed);
  }, [tab.asset]);
  function changedMarks() {
    window.dispatchEvent(
      new CustomEvent("atlas:pdf-marks", { detail: tab.asset }),
    );
    refresh();
  }
  function saveMark(anchor: any, style: Pen, points?: number[][], body = "") {
    const key = JSON.stringify([
      anchor.asset_id,
      anchor.pdf_page_index,
      anchor.rects,
      style,
      color,
      points,
      body,
    ]);
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    act(async () => {
      try {
        const rects = anchor.rects as number[][];
        const framed = style === "area" && rects.length > 1;
        const added = await api(overlay ? overlay + "/edit" : "annotations", "POST", {
          ...(overlay && {op:"mark",source:tab.asset}),
          anchor: framed
            ? {
                ...anchor,
                rects: [
                  rects.reduce((box, r) => [
                    Math.min(box[0], r[0]),
                    Math.min(box[1], r[1]),
                    Math.max(box[2], r[2]),
                    Math.max(box[3], r[3]),
                  ]),
                ],
              }
            : anchor,
          style,
          color,
          points,
          body,
        });
        addedMarks.current.push(added.id);
        if (currentPick.current === anchor) {
          const native = window.getSelection();
          if (native && scroller.current?.contains(native.anchorNode))
            native.removeAllRanges();
          onPick(null);
        }
        setCompose(null);
        changedMarks();
      } finally {
        inFlight.current.delete(key);
      }
    });
  }
  function markup(anchor: any, style: Pen, points?: number[][]) {
    currentPick.current = anchor;
    onPick(anchor);
    if (style === "note" || style === "text")
      setCompose({ anchor, style, body: "" });
    else saveMark(anchor, style, points);
  }
  function choosePen(pen: Pen) {
    if (
      selection &&
      ["highlight", "underline", "text", "note", "area"].includes(pen)
    ) {
      markup(selection, pen);
      setTool("select");
    } else setTool((old) => (old === pen ? "select" : pen));
  }
  function removeMarks(targets: PdfMark[]) {
    const ids = new Set(targets.map((m) => m.id));
    setHiddenMarks((old) => new Set([...old, ...ids]));
    act(async () => {
      try {
        await api(
          overlay ? overlay + "/edit" : "literature/assets/" + tab.asset + "/annotations/erase",
          "POST",
          overlay ? {op:"mark",source:tab.asset,erase:targets.map(({id,rev})=>({id,rev}))} : {
            marks: targets.map(({ id, rev }) => ({ id, rev })),
          },
        );
        addedMarks.current = addedMarks.current.filter((id) => !ids.has(id));
        if (ids.has(noteId)) setNoteId("");
      } catch (error) {
        setHiddenMarks((old) => new Set([...old].filter((id) => !ids.has(id))));
        throw error;
      } finally {
        changedMarks();
      }
    });
  }
  function removeMark(mark: PdfMark) {
    removeMarks([mark]);
  }
  function findInPdf(term: string) {
    F(term);
    S("find");
    void search(term);
  }
  function openSelectionMenu(pick: any, x: number, y: number) {
    if (pick !== currentPick.current || !scroller.current) return;
    references.dismiss();
    desk.setMenu({
      origin: scroller.current,
      x,
      y,
      actions: [
        ...(pick.quote ? [
          copyAction(tr("复制"), pick.quote),
          { label: tr("在 PDF 中查找"), run: () => findInPdf(pick.quote) },
        ] : []),
        { label: tr("添加高亮"), run: () => saveMark(pick, "highlight") },
        { label: tr("添加下划线"), run: () => saveMark(pick, "underline") },
        { label: tr("添加边框"), run: () => saveMark(pick, "area") },
        ...(pick.location === "region" ? [
          { label: tr("引用到笔记"), run: () => insertExcerpt(pick, "region") },
        ] : [
          { label: tr("插入阅读笔记"), run: () => insertExcerpt(pick) },
          { label: tr("引用原文公式"), run: () => insertExcerpt(pick, "equation") },
        ]),
        {
          label: tr("发送到 AI 对话"),
          run: () => askSelection(pick, !pick.quote),
        },
        ...pageCopyActions(tab.filename, pick.pdf_page_index + 1),
      ],
    });
  }
  const noteAction: NoteAction = (mark, origin, point) => {
    if (!origin) {
      setNoteId(mark.id);
      return;
    }
    const bounds = origin.getBoundingClientRect();
    desk.setMenu({
      origin,
      x: point?.x ?? bounds.left,
      y: point?.y ?? bounds.bottom,
      actions: [
        { label: tr("查看便签"), run: () => setNoteId(mark.id) },
        { label: tr("删除便签"), run: () => removeMark(mark) },
      ],
    });
  };
  const [doc, D] = useState<any>(),
    [labels, L] = useState<string[] | null>(null),
    [width, W] = useState(550),
    [firstRatio, setFirstRatio] = useState(1.32),
    [ratios, setRatios] = useState<Record<number, number>>({}),
    [availableHeight, setAvailableHeight] = useState(700),
    [error, E] = useState(""),
    [find, F] = useState(""),
    [hits, H] = useState<any[]>([]),
    [outlineFor, O] = useState<{ doc: pdfjs.PDFDocumentProxy; items: OutlineItem[] }>(),
    [show, S] = useState(""),
    [visible, V] = useState(pos.page || 0),
    [dismissedFocus, dismissFocus] = useState<any>(null);
  const [index, setIndex] = useState<ReadingNavigation | null>(null);
  useEffect(() => {
    if (sourceUrl) return;
    let live = true,
      timer: ReturnType<typeof setTimeout>,
      previous = "";
    const controller = new AbortController();
    const path = "literature/assets/" + tab.asset + "/navigation";
    let requested = false, retryDelay = 400;
    async function load() {
      try {
        const next = (await api(
          path + "?cached_only=true",
          "GET", undefined, controller.signal,
        )) as ReadingNavigation & { deferred?: boolean; rebuilding?: boolean };
        if (!live || next.asset !== tab.asset) return;
        if (next.deferred) {
          // Never requeue a cancelled or failed job in a polling loop.
          if (requested) return;
          requested = true;
          timer = setTimeout(async () => {
            try {
              const task = await api(path, "POST", undefined, controller.signal);
              if (live) timer = setTimeout(load, task.pending ? retryDelay : 0);
            } catch { /* Native links remain usable if the worker is unavailable. */ }
          }, 350);
          return;
        }
        if (next.rebuilding) requested = true;
        // A complete index is read only once. Avoid duplicating long OCR
        // transcripts as a JSON string unless there will be another poll.
        const encoded = next.pending ? JSON.stringify(next) : "";
        if (!next.pending || encoded !== previous) {
          previous = encoded;
          // A target or job-status update does not invalidate identical OCR text.
          setIndex((old) => {
            if (old?.asset === next.asset) {
              for (const [page, rows] of Object.entries(next.ocr)) {
                if (
                  old.ocr[page] &&
                  JSON.stringify(old.ocr[page]) === JSON.stringify(rows)
                )
                  next.ocr[page] = old.ocr[page];
              }
            }
            return next;
          });
        }
        if (next.pending) {
          timer = setTimeout(load, next.rebuilding ? retryDelay : 2500);
          retryDelay = Math.min(2500, retryDelay * 2);
        }
      } catch {
        /* The PDF's own links and text layer remain available. */
      }
    }
    void load();
    return () => {
      live = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [tab.asset, tab.state, sourceUrl]);
  const navigation = index?.asset === tab.asset ? index : undefined;
  const outline = doc && outlineFor?.doc === doc ? outlineFor.items : null;
  const readingSections = useMemo(() => readingOutline(outline, navigation), [outline, navigation]);
  const scroller = useRef<HTMLDivElement>(null),
    mounted = useRef(true),
    restored = useRef(false),
    seq = useRef(0);
  const page = doc ? Math.min(doc.numPages - 1, Math.max(0, pos.page || 0)) : pos.page || 0,
    rotation = pos.rotation || 0,
    ratio = ratios[page] ?? firstRatio,
    fit = pos.fit || (pos.zoom && pos.zoom !== 1 ? "custom" : "width"),
    zoom =
      fit === "page"
        ? Math.max(
            0.08,
            Math.min(
              1,
              (availableHeight - 28) /
                (width * (rotation % 180 ? 1 / ratio : ratio)),
            ),
          )
        : fit === "width"
          ? 1
          : pos.zoom || 1,
    continuous = pos.mode !== "single",
    mark = selection || (focus !== dismissedFocus ? focus : null);
  const defaultRatio = useRef(firstRatio);
  const rasterWidth = usePdfRasterWidth(width * zoom, doc, pos.zoom ?? 1, rotation);
  useLayoutEffect(() => {
    if (doc && sourceUrl?.startsWith("/api/v1/research-space/") && width > 0) projectWidth = width;
  }, [doc, sourceUrl, width]);
  useLayoutEffect(() => {
    // Keep just a geometry hint. Never hold the document, canvas or text.
    if (doc && !sourceUrl && rasterWidth > 0) libraryView = { width: rasterWidth, rotation };
  }, [doc, sourceUrl, rasterWidth, rotation]);
  const recordRatio = useCallback(
    (n: number, ratio: number) => {
      if (Math.abs(ratio - defaultRatio.current) > 0.0001)
        setRatios((old) => (old[n] === ratio ? old : { ...old, [n]: ratio }));
    },
    [],
  );
  function pageAspect(n: number) {
    const ratio = ratios[n] ?? firstRatio;
    return rotation % 180 ? 1 / ratio : ratio;
  }
  function pageHeight(n: number) {
    return width * zoom * pageAspect(n) + 10;
  }
  useEffect(() => {
    if (!mark || editingNote || compose) return;
    function clear(e: PointerEvent | KeyboardEvent) {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e instanceof PointerEvent && (e.button !== 0 || e.ctrlKey)) return;
      const target = e.target as Element;
      const ownPane = scroller.current?.closest(".reader-pane");
      const eventPane = target?.closest?.(".reader-pane");
      if (
        (eventPane && ownPane !== eventPane) ||
        target?.closest?.(".codex-panel, .assistant-toggle, .ex-clip, [role=dialog], [role=menu]") ||
        (e instanceof PointerEvent && target?.closest?.(".floating-reader-tools, [role=separator]")) ||
        (!selection && target?.closest?.(".dock-handle"))
      )
        return;
      if (
        e instanceof KeyboardEvent &&
        ownPane &&
        !ownPane.classList.contains("active")
      )
        return;
      if (e instanceof KeyboardEvent) {
        e.preventDefault();
        e.stopPropagation();
        if (tool === "capture") setTool("select");
      }
      const native = window.getSelection();
      if (native && scroller.current?.contains(native.anchorNode))
        native.removeAllRanges();
      dismissFocus(focus);
      if (selection) onPick(null);
    }
    document.addEventListener("pointerdown", clear, true);
    document.addEventListener("keydown", clear, true);
    return () => {
      document.removeEventListener("pointerdown", clear, true);
      document.removeEventListener("keydown", clear, true);
    };
  }, [mark, editingNote, compose, focus, onPick, selection, tool]);
  useLayoutEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const url = sourceUrl || fileUrl(tab.asset);
    const e = acquireSourceFile(url, !sourceUrl, tab.size);
    const publish = (d: pdfjs.PDFDocumentProxy, aspect: number) => {
      if (cancelled) return;
      defaultRatio.current = aspect;
      setFirstRatio(aspect);
      D(d);
      // Labels are used for quotations even with the outline closed.
      void d.getPageLabels().then((labels) => { if (!cancelled) L(labels); }).catch(() => {});
    };
    // The reservation holds the exact source open until it is claimed.
    // Restore the page geometry in the same layout pass as the pane width.
    const first = prepared?.url === url && prepared.first;
    if (first) publish(first.doc, first.aspect);
    else void e.file.promise.then(async (d) => {
      if (cancelled) return;
      const view = (await d.getPage(1)).getViewport({ scale: 1 });
      publish(d, view.height / view.width);
    }).catch((e) => { if (!cancelled) E(e.message); });
    return () => {
      cancelled = true;
      mounted.current = false;
      e.release();
    };
  }, [tab.asset, sourceUrl]);
  // Don't parse a whole document outline on the critical path of every
  // rapid tab switch. An open navigation pane still gets it immediately.
  useEffect(() => {
    if (!doc || outline !== null) return;
    let alive = true;
    const load = () => {
      void doc.getOutline().then((items) => { if (alive) O({ doc, items: items || [] }); }).catch(() => {});
    };
    if (nav === "open") load();
    const timer = nav === "open" ? undefined : setTimeout(load, 200);
    return () => { alive = false; clearTimeout(timer); };
  }, [doc, nav === "open", outline]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (el.clientWidth && el.clientHeight) {
      W(el.clientWidth);
      setAvailableHeight(el.clientHeight);
    }
    let lastWidth = el.clientWidth, lastHeight = el.clientHeight;
    const ro = new ResizeObserver(([e]) => {
      // A hidden tab must not resize the PDF to a one-pixel page.
      if (!e.contentRect.width || !e.contentRect.height) return;
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h || (w === lastWidth && h === lastHeight)) return;
      lastWidth = w;
      lastHeight = h;
      // Commit page geometry and restore the anchor in this resize frame.
      flushSync(() => { W(w); setAvailableHeight(h); });
    });
    ro.observe(scroller.current);
    return () => ro.disconnect();
  }, []);
  const freelyScrolling = useRef<any>(null);
  // On a fast trackpad a 1/4 viewport buffer can disappear between two
  // frames. Reserve a few frames of travel in both directions so reversing
  // over the same seam doesn't cancel and restart a Retina raster.
  const [travel, setTravel] = useState(0);
  const coast = useRef(0);
  useEffect(() => () => clearTimeout(coast.current), []);
  function trackMotion(delta: number, height: number) {
    if (!delta) return;
    const next = pdfScrollLead(delta, height);
    if (!next || !continuous) {
      clearTimeout(coast.current);
      setTravel(0);
      return;
    }
    // Keep the warm edge through brief pauses and direction changes.
    if (next > travel) setTravel(next);
    clearTimeout(coast.current);
    coast.current = window.setTimeout(() => setTravel(0), 300);
  }
  // scrollTop is quantized by the display scale. Do not feed that rounding
  // back into the next frame's resize, or a long drag creeps down the page.
  const restoredAnchor = useRef<{ page: number; top: number; fraction: number } | undefined>(undefined);
  function recordScroll(el: HTMLDivElement, magnification?: number) {
    if (!el.childElementCount || !el.clientWidth || !el.clientHeight) return;
    const anchor = restoredAnchor.current;
    const anchored = magnification == null && anchor?.top === el.scrollTop;
    if (!anchored) restoredAnchor.current = undefined;
    references.dismiss();
    let n = page;
    if (continuous) {
      if (magnification == null && !anchored)
        trackMotion(el.scrollTop - (getPos().scroll || 0), el.clientHeight);
      const line = el.scrollTop + 1;
      let low = 0, high = el.children.length;
      while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2);
        if ((el.children[mid] as HTMLElement).offsetTop <= line) low = mid;
        else high = mid;
      }
      n = el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1
        ? el.children.length - 1 : low;
      if (visible !== n) V(n);
    }
    const row = el.children[continuous ? n : 0] as HTMLElement;
    const fraction = anchored && anchor.page === n ? anchor.fraction :
      clamp((el.scrollTop - (continuous ? row.offsetTop : 0)) /
      (row.getBoundingClientRect().height || pageHeight(n)));
    const samePage = n === page && visible === page && magnification == null && nav !== "open";
    const bounds = samePage && continuous ? paintBounds(fraction) : null;
    const quiet = samePage && (!bounds ||
      (bounds.firstPaint === firstPaint && bounds.lastPaint === lastPaint));
    setPos({
      page: n,
      scroll: Math.max(0, el.scrollTop),
      x: Math.max(0, el.scrollLeft),
      page_fraction: fraction,
      mode: continuous ? "continuous" : "single",
      ...(magnification != null && { zoom: magnification, fit: "custom" }),
    }, quiet);
  }
  const pinching = usePdfPinch(scroller, doc, zoom, 0.2, (value) => {
    freelyScrolling.current = focus;
    recordScroll(scroller.current, value);
  });
  const turn = useRef<(() => void) | undefined>(undefined);
  const cancelTurn = useCallback(() => {
    turn.current?.();
    turn.current = undefined;
  }, []);
  useLayoutEffect(() => {
    const area = scroller.current;
    area?.addEventListener("wheel", cancelTurn, { passive: true });
    area?.addEventListener("pointerdown", cancelTurn);
    return () => {
      cancelTurn();
      area?.removeEventListener("wheel", cancelTurn);
      area?.removeEventListener("pointerdown", cancelTurn);
    };
  }, [doc, cancelTurn]);
  function jump(n: number, fraction = 0) {
    freelyScrolling.current = focus;
    const el = scroller.current;
    if (!doc || !el) return;
    cancelTurn();
    n = Math.min(doc.numPages - 1, Math.max(0, n));
    fraction = clamp(fraction);
    turn.current = turnPdfPage(el, n, () => {
      const offset = (continuous ? pageTop(n) : 0) + fraction * pageHeight(n);
      clearTimeout(coast.current);
      setTravel(0);
      V(n);
      setPos({ page: n, scroll: offset, page_fraction: fraction });
      el.scrollTop = offset;
    });
  }
  function pageTop(n: number) {
    const el = scroller.current;
    const item = el?.querySelector<HTMLElement>('[data-page="' + n + '"]');
    return n && item ? item.offsetTop : 0;
  }
  const sizing = useMemo(() => ({}), [doc, continuous, width, zoom, fit, rotation, firstRatio]);
  const restoredSize = useRef<object>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!doc || !el || pinching.current) return;
    // A newly decoded page can report its true aspect after the next
    // trackpad tick. Never overwrite that live movement with an older
    // scroll event. Resizing, rotation and initial restoration still anchor.
    if (restoredSize.current === sizing && Math.abs(el.scrollTop - (pos.scroll || 0)) > 1) return;
    restoredSize.current = sizing;
    V(page);
    const top = continuous ? pageTop(page) : 0;
    const height = pageHeight(page);
    const legacy =
      (pos.scroll || 0) - (continuous && pos.mode === "continuous" ? top : 0);
    const within =
      pos.page_fraction != null
        ? pos.page_fraction * height
        : legacy >= 0 && legacy < height
          ? legacy
          : 0;
    el.scrollTop = top + within;
    restoredAnchor.current = Math.abs(el.scrollTop - top - within) <= 1
      ? { page, top: el.scrollTop, fraction: within / height } : undefined;
    el.scrollLeft = fit === "custom" ? pos.x || 0 : 0;
    restored.current = true;
  }, [sizing, ratios]);
  useLayoutEffect(() => {
    if (focus?.pdf_page_index != null && doc && !focus.rects?.length) jump(focus.pdf_page_index);
  }, [focus, doc]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!doc || !el || !focus?.rects?.length || focus === dismissedFocus || focus === freelyScrolling.current) return;
    const n = focus.pdf_page_index;
    const wrapper = el.querySelector<HTMLElement>('[data-page="' + n + '"]');
    if (!wrapper || !Number.isInteger(n) || n < 0 || n >= doc.numPages) return;
    let live = true;
    const releaseAnchor = () => { freelyScrolling.current = focus; };
    el.addEventListener("wheel", releaseAnchor, { passive: true });
    el.addEventListener("touchmove", releaseAnchor, { passive: true });
    doc.getPage(n + 1).then((pdfPage: pdfjs.PDFPageProxy) => {
      if (!live || focus === freelyScrolling.current || !el.clientHeight) return;
      const angle = (pdfPage.rotate + rotation) % 360;
      const base = pdfPage.getViewport({ scale: 1, rotation: angle });
      const view = pdfPage.getViewport({ scale: width * zoom / base.width, rotation: angle });
      const rects: number[][] = focus.coordinates === "pdf-normalized"
        ? focus.rects.map(r => canonical(view, r, true)) : focus.rects;
      const left = Math.min(...rects.map(r => r[0])), right = Math.max(...rects.map(r => r[2]));
      const top = Math.min(...rects.map(r => r[1])), bottom = Math.max(...rects.map(r => r[3]));
      const pageBox = wrapper.getBoundingClientRect(), scrollBox = el.getBoundingClientRect();
      const tools = el.closest(".article-reader")?.querySelector(".source-toolbar")?.getBoundingClientRect();
      const dock = el.closest(".shell")?.querySelector(".dock-panel.is-open")?.getBoundingClientRect();
      const visibleTop = Math.max(scrollBox.top, tools?.height ? tools.bottom : scrollBox.top);
      const visibleBottom = Math.min(scrollBox.top + el.clientHeight, dock?.height ? dock.top : scrollBox.bottom);
      const room = visibleBottom - visibleTop;
      if (room <= 0) return;
      const y = (bottom - top) * view.height + 12 > room
        ? pageBox.top + top * view.height - visibleTop - 6
        : pageBox.top + (top + bottom) / 2 * view.height - (visibleTop + visibleBottom) / 2;
      const pageLeft = pageBox.left + Math.max(0, (wrapper.clientWidth - view.width) / 2);
      const x1 = pageLeft + left * view.width, x2 = pageLeft + right * view.width;
      const x = x1 < scrollBox.left || x2 > scrollBox.left + el.clientWidth
        ? (x1 + x2) / 2 - scrollBox.left - el.clientWidth / 2 : 0;
      V(n);
      el.scrollBy({ top: y, left: x, behavior: "instant" });
      setPos({ page: n, scroll: el.scrollTop,
        page_fraction: clamp((el.scrollTop - (continuous ? pageTop(n) : 0)) / pageHeight(n)) });
    }).catch(error => { if (live) E(error.message); });
    return () => {
      live = false;
      el.removeEventListener("wheel", releaseAnchor);
      el.removeEventListener("touchmove", releaseAnchor);
    };
  }, [doc, focus, dismissedFocus, continuous, width, zoom, rotation, availableHeight, firstRatio, ratios]);
  async function search(term = find) {
    const token = ++seq.current;
    H([]);
    if (!term.trim() || !doc) return;
    const rows = [];
    for (let i = 0; i < doc.numPages; i++) {
      if (token !== seq.current || !mounted.current) return;
      const native = (await (await doc.getPage(i + 1)).getTextContent()).items
        .map((x) => x.str || "")
        .join(" ");
      const optical = navigation?.ocr[i]?.map(line => line.text).join(" ");
      const text = optical && (navigation?.optical_pages?.includes(i) || !native.trim()) ? optical : native;
      const at = text.toLowerCase().indexOf(term.toLowerCase());
      if (at >= 0) {
        rows.push({ page: i, text: text.slice(Math.max(0, at - 22), at + 70) });
        if (rows.length >= 100) break;
      }
    }
    if (mounted.current && seq.current === token) H(rows);
  }
  const trail = useRef<{ page: number; fraction: number }[]>([]);
  function rememberPosition() {
    const offset =
      (scroller.current?.scrollTop || 0) - (continuous ? pageTop(page) : 0);
    trail.current.push({ page, fraction: clamp(offset / pageHeight(page)) });
  }
  const references = useReferencePreview(doc, (target, y, centered) => {
    rememberPosition();
    const inset = centered ? (scroller.current?.clientHeight || 0) / 2 : 32;
    jump(target, y - inset / pageHeight(target));
  }, navigation, sourceUrl ? undefined : result => insertExcerpt({asset_id:tab.asset, pdf_page_index:result.page, rects:[result.region],
    coordinates:"pdf-normalized", printed_page_label:labels?.[result.page], quote:""}, result.kind, result.number),
    findInPdf);
  function gotoPosition(n: number, fraction = 0) {
    rememberPosition();
    jump(n, fraction);
  }
  function goBack() {
    const previous = trail.current.pop();
    if (previous) jump(previous.page, previous.fraction);
  }
  function revealSection(section: string) {
    setNavSection(section);
    setNav("open");
  }
  function closeNarrowNavigation() {
    if ((scroller.current?.closest(".article-reader")?.clientWidth || 0) <= 620)
      setNav("closed");
  }
  async function traverse(o: OutlineItem) {
    const location = await documentLocation(doc, o, rotation);
    if (location) {
      gotoPosition(
        location.page,
        Math.max(0, location.fraction - 24 / pageHeight(location.page)),
      );
      closeNarrowNavigation();
      S("");
    }
  }
  async function openMark(m: PdfMark) {
    const pageDoc = await doc.getPage(m.pdf_page_index + 1);
    const v = pageDoc.getViewport({
      scale: 1,
      rotation: (pageDoc.rotate + rotation) % 360,
    });
    const r = m.rects[0];
    const top = r
      ? m.coordinates === "pdf-normalized"
        ? canonical(v, r, true)[1]
        : r[1]
      : 0;
    gotoPosition(m.pdf_page_index, Math.max(0, top - 0.12));
    closeNarrowNavigation();
  }
  function selectTool(next: PdfTool) {
    eraser.cancel();
    references.dismiss();
    S("");
    setTool(next);
  }
  const actions: ToolbarAction[] = [
    {
      id: "outline",
      group: "view",
      label: "文章目录",
      icon: PanelLeft,
      expanded: nav === "open",
      run: () => (nav === "open" ? setNav("closed") : revealSection("outline")),
    },
    {
      id: "zoom-out",
      group: "view",
      label: "缩小",
      icon: ZoomOut,
      run: () => setPos({ zoom: Math.max(0.2, zoom - 0.15), fit: "custom" }),
    },
    {
      id: "zoom-in",
      group: "view",
      label: "放大",
      icon: ZoomIn,
      run: () => setPos({ zoom: Math.min(4, zoom + 0.15), fit: "custom" }),
    },
    {
      id: "fit-width",
      group: "view",
      label: "适合页宽",
      icon: MoveHorizontal,
      run: () => setPos({ fit: "width", zoom: 1 }),
    },
    {
      id: "fit-page",
      group: "view",
      label: "适合整页",
      icon: File,
      run: () => setPos({ fit: "page" }),
    },
    {
      id: "back",
      group: "nav",
      label: "返回上一阅读位置",
      icon: Undo2,
      disabled: !trail.current.length,
      run: goBack,
    },
    {
      id: "previous",
      group: "nav",
      label: "上一页",
      icon: ChevronUp,
      disabled: !page,
      run: () => jump(page - 1),
    },
    {
      id: "next",
      group: "nav",
      label: "下一页",
      icon: ChevronDown,
      disabled: !doc || page >= doc.numPages - 1,
      run: () => jump(page + 1),
    },
    ...(Object.keys(pens) as Pen[]).map((pen) => ({
      id: pen,
      group: "pens" as const,
      ...pens[pen],
      pen: true,
      pressed: tool === pen,
      run: () => {
        S("");
        choosePen(pen);
      },
    })),
    {
      id: "capture",
      group: "pens",
      label: "框选区域",
      icon: Scan,
      pressed: tool === "capture",
      run: () => selectTool(tool === "capture" ? "select" : "capture"),
    },
    {
      id: "eraser",
      group: "pens",
      label: "橡皮擦",
      icon: Eraser,
      pressed: tool === "eraser",
      run: () => {
        onPick(null);
        selectTool(tool === "eraser" ? "select" : "eraser");
      },
    },
    {
      id: "color",
      group: "pens",
      label: "批注颜色",
      icon: ChevronDown,
      color,
      expanded: show === "colors",
      run: () => S(show === "colors" ? "" : "colors"),
    },
    {
      id: "theme",
      group: "end",
      label: "PDF 主题",
      icon: ALargeSmall,
      expanded: show === "paper",
      run: () => S(show === "paper" ? "" : "paper"),
    },
    {
      id: "find",
      group: "end",
      label: "在 PDF 中查找",
      icon: Search,
      expanded: show === "find",
      run: () => S(show === "find" ? "" : "find"),
    },
    {
      id: "annotations",
      group: "end",
      label: "文内批注",
      icon: StickyNote,
      extra: true,
      run: () => revealSection("annotations"),
    },
    {
      id: "save-pdf",
      group: "end",
      label: "将 PDF 另存为…",
      icon: Download,
      extra: true,
      run: savePdf,
    },
    {
      id: "undo",
      group: "pens",
      label: "撤销上一笔",
      icon: Undo2,
      extra: true,
      disabled: !lastAdded,
      run: () => lastAdded && removeMark(lastAdded),
    },
    {
      id: "rotate",
      group: "view",
      label: "旋转",
      icon: RotateCw,
      extra: true,
      run: () => setPos({ rotation: (rotation + 90) % 360 }),
    },
    {
      id: "continuous",
      group: "view",
      label: "连续滚动",
      icon: ScrollText,
      extra: true,
      pressed: continuous,
      run: () => {
        restored.current = false;
        setPos({
          mode: continuous ? "single" : "continuous",
          page,
          scroll: 0,
          page_fraction: 0,
        });
      },
    },
    ...evidenceActions,
  ];
  // Dormant page boxes provide exact scroll geometry. Share them across
  // scroll/annotation updates and only rebuild pages in the render window.
  function pageBoxStyle(n: number) {
    // Resizing a pane should not rebuild hundreds of offscreen React nodes.
    return {
      width: "calc(var(--pdf-box-width) * var(--pdf-pinch, 1))",
      height: `calc(var(--pdf-box-width) * ${pageAspect(n)} * var(--pdf-pinch, 1) + 10px)`,
    };
  }
  const pageBoxes = useMemo(() => {
    if (!doc || !continuous) return [];
    return Array.from({ length: doc.numPages }, (_, n) =>
      <div key={n} data-page={n} style={pageBoxStyle(n)} />);
  }, [doc, continuous, rotation, firstRatio, ratios]);
  const crop = usePdfChat(sourceUrl && !overlay ? tab.filename : "", undefined, E);
  if (sourceUrl && error && !doc)
    return (
      <>
        <div className="afp-bar" data-pane-drag>
          <FileTitle title={bar?.title || tab.filename} />
          <div className="afp-grow" />
          {bar?.actions}
          {closePane && <button type="button" data-close-pane title={tr("关闭此窗格")} onClick={closePane}><X size={14} /></button>}
        </div>
        <iframe className="project-pdf-native" title={tab.filename} src={sourceUrl} />
      </>
    );
  const projectActions: ToolbarAction[] = sourceUrl && !overlay && [
    ...(crop.enabled ? [{id:"capture", label:"框选区域", icon:Scan, group:"pens" as const,
      pressed:crop.active, run:crop.toggle}] : []),
    ...actions.filter(a => a.group !== "pens" && !["annotations", "save-pdf"].includes(a.id)),
    {
      id: "open-pdf", group: "end", label: "在浏览器中打开 PDF", icon: ExternalLink, extra: true,
      run: () => window.open(sourceUrl + "#page=" + (page + 1), "_blank", "noopener,noreferrer"),
    },
    {
      id: "download", group: "end", label: "下载原件", icon: Download, extra: true,
      run: () => {
        const link = document.createElement("a");
        link.href = sourceUrl;
        link.download = tab.filename;
        link.click();
      },
    },
  ];
  // Keep all page boxes for precise jumps. Budget the offscreen region in
  // viewport pixels, not in pages: a zoomed page can span several screens.
  const anchor = doc ? Math.min(doc.numPages - 1, Math.max(0, visible)) : 0;
  // A jump to the start of a page used to put the *previous* page first
  // in the worker queue. Keep it on ordinary scrolling, but after a jump
  // give the visible pages priority over speculative decoding.
  const [settledPage, settlePage] = useState(-1);
  useEffect(() => {
    if (!doc || !continuous) return;
    const timer = setTimeout(() => settlePage(anchor), 135);
    return () => clearTimeout(timer);
  }, [anchor, doc, continuous]);
  function paintBounds(fraction: number | null) {
    let firstPaint = anchor;
    let lastPaint = anchor;
    if (!continuous || !doc) return { firstPaint, lastPaint };
    const height = pageHeight(anchor);
    // Legacy saved positions can have a scroll offset without a fraction.
    // In that case cover both ends until the first scroll measurement.
    const known = fraction != null;
    const within = known ? clamp(fraction) * height : 0;
    // A flick can expose the first seam before the very first scroll event
    // has scheduled a raster. Warm that neighbour for small split panes only.
    const smallSheet = rasterWidth * height * pdfPixelRatio({width:rasterWidth, height}) ** 2 < 2_500_000;
    const idle = smallSheet ? Math.min(480, height * 0.75) : Math.min(256, availableHeight * 0.25);
    const ahead = Math.max(travel, idle);
    let below = availableHeight - (known ? height - within : 0);
    while (below > 0 && lastPaint + 1 < doc.numPages)
      below -= pageHeight(++lastPaint);
    // At the end, a short last page may be anchored at the bottom.
    let above = Math.max(0, below) - within;
    while (above > 0 && firstPaint > 0) above -= pageHeight(--firstPaint);
    if (travel || !known || Math.abs(anchor - settledPage) <= 1 || within > 2)
      firstPaint = pdfWarmEdge(firstPaint, -1, doc.numPages, -above, ahead, rasterWidth, pageHeight);
    lastPaint = pdfWarmEdge(lastPaint, 1, doc.numPages, -below, ahead, rasterWidth, pageHeight);
    return { firstPaint, lastPaint };
  }
  const { firstPaint, lastPaint } = paintBounds(
    page === anchor && (pos.page_fraction != null || !pos.scroll) ? pos.page_fraction ?? 0 : null,
  );
  const pages = pageBoxes.slice();
  if (doc) for (let n = continuous ? firstPaint : page; n <= (continuous ? lastPaint : page); n++) {
    pages[continuous ? n : 0] = (
      <div
        key={n}
        data-page={n}
        style={pageBoxStyle(n)}
      >
          <PdfPage
            libraryPage={!sourceUrl}
            {...{
              doc,
              width,
              rasterWidth,
              zoom,
              rotation,
              region,
              onPick,
              selection,
              openSelectionMenu,
              labels,
              tool,
            }}
            savedMarks={marksByPage.get(n) ?? []}
            onMarkup={markup}
            noteAction={noteAction}
            erasingMarks={eraser.preview}
            focus={mark}
            onPageRatio={recordRatio}
            references={references}
            navigation={navigation}
            asset={tab.asset}
            number={n}
            linkJump={traverse}
          />
      </div>
    );
  }
  return (
    <>
      <FloatingReadingTools
        pdf
        open={show === "find"}
        pinned={!!desk.settings.focusPdfToolsPinned}
        onDismiss={() => S("")}
      >
        <PdfToolbar
          bar={bar}
          actions={projectActions || actions}
          readOnly={!!sourceUrl && !overlay}
          close={closePane}
          pointer={tool === "select"}
          select={() => selectTool("select")}
          pageField={
            <PdfPageField
              page={page}
              count={doc?.numPages || 0}
              go={gotoPosition}
            />
          }
        />
        {show === "colors" && (
          <div className="pdf-tool-popover pdf-colors-pop">
            <Palette
              color={color}
              choose={(v) => {
                desk.change({ pdfPenColor: v });
                S("");
              }}
            />
          </div>
        )}
        {show === "paper" && (
          <div
            className="pdf-tool-popover pdf-theme-pop"
            role="group"
            aria-label={tr("PDF 主题")}
          >
            <button type="button" className="pdf-follow-theme" aria-pressed={paperChoice === "auto"}
              onClick={() => { changeAppearance({pdf_paper:"auto"}); S(""); }}>
              <span aria-hidden="true"><Link2 size={16}/></span>{tr("跟随界面")}
            </button>
            {(Object.keys(papers) as Paper[]).map((key) => (
              <button
                key={key}
                aria-pressed={paperChoice === key}
                onClick={() => {
                  changeAppearance({ pdf_paper: key });
                  S("");
                }}
              >
                <span
                  style={{
                    background: papers[key].background,
                    color: papers[key].ink,
                  }}
                >
                  Aa
                </span>
                {tr(papers[key].label)}
              </button>
            ))}
          </div>
        )}
        {show === "find" && (
          <div className="reader-pop pdf-tool-popover pdf-find">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                search();
              }}
            >
              <Search />
              <input
                autoFocus
                aria-label={tr("在 PDF 中查找")}
                value={find}
                onChange={(e) => F(e.target.value)}
              />
              <button>{tr("查找")}</button>
            </form>
            {hits.map((h) => (
              <button
                key={h.page}
                onClick={() => {
                  gotoPosition(h.page);
                  S("");
                }}
              >
                p.{h.page + 1} · {h.text}
              </button>
            ))}
          </div>
        )}
      </FloatingReadingTools>
      <ErrorLine text={error || markError} />
      <div
        className="pdf-work-area"
        {...surface.props}
        data-paper={paper}
        style={
          {
            ...surface.props.style,
            "--pdf-eraser-cursor": eraserCursor,
            "--pen-color": color,
          } as React.CSSProperties
        }
      >
        {surface.element}
        {!!nav && (
          <PdfNavigator
            open={nav === "open"}
            doc={doc}
            outline={readingSections}
            page={page}
            fraction={pos.page_fraction || 0}
            rotation={rotation}
            section={navSection}
            setSection={setNavSection}
            close={() => setNav("closed")}
            navigate={traverse}
            marks={saved}
            removeMark={sourceUrl && !overlay ? undefined : removeMark}
            openMark={openMark}
          />
        )}
        <div
          className="article-scroll pdf-scroll"
          style={{ "--pdf-box-width": width * zoom + "px" } as React.CSSProperties}
          data-fit={fit}
          data-erasing={tool === "eraser" || undefined}
          {...eraser.handlers}
          ref={scroller}
          data-chat-crop={crop.active || undefined}
          onPointerDownCapture={eraser.handlers.onPointerDownCapture ?? crop.down}
          onContextMenu={e => {
            const origin = e.currentTarget;
            const target = e.target as Element;
            const sheet = target.closest<HTMLElement>("[data-page]");
            if (!sheet || !origin.contains(sheet) || e.defaultPrevented ||
                target.closest("a,button,input,[role=menu]")) return;
            const extra = [
              ...pageCopyActions(tab.filename, Number(sheet.dataset.page) + 1),
              {label: tr("适合页宽"), run: () => setPos({ fit: "width", zoom: 1 }), divider: true},
              {label: tr("适合整页"), run: () => setPos({ fit: "page" })},
            ];
            if (crop.enabled) return crop.menu(e, extra, findInPdf);
            const quote = selectedText(origin);
            const send = ask && tab.work ? {
              label: tr("发送到 AI 对话"),
              run: () => ask(quote ? {text: tab.filename + "\n" + quote, consent: true}
                : {originals: [{asset_id: tab.asset, work_id: tab.work, version_id: tab.version, name: tab.filename}]}),
            } : fileChatAction(desk, origin, quote);
            e.preventDefault();
            e.stopPropagation();
            references.dismiss();
            desk.setMenu({origin, x: e.clientX, y: e.clientY, actions: [
              ...(quote ? [
                copyAction(tr("复制"), quote),
                {label: tr("在 PDF 中查找"), run: () => findInPdf(quote)},
              ] : []),
              ...(send ? [send] : []),
              ...extra,
            ]});
          }}
          data-reading-mode={continuous ? "continuous" : "single"}
          data-current-page={page}
          tabIndex={0}
          aria-label={tr("PDF 阅读区")}
          onKeyDown={(e) => {
            if (
              selection &&
              e.target === scroller.current &&
              (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
            ) {
              const target = scroller.current.querySelector(".pdf-selection");
              if (target) {
                const rect = target.getBoundingClientRect();
                e.preventDefault();
                e.stopPropagation();
                openSelectionMenu(
                  selection,
                  rect.left + rect.width / 2,
                  rect.bottom,
                );
                return;
              }
            }
            if (e.key === "Escape" && tool !== "select") {
              eraser.cancel();
              e.stopPropagation();
              setTool("select");
              return;
            }
            if (
              (e.metaKey || e.ctrlKey) &&
              !e.shiftKey &&
              e.key.toLowerCase() === "z" &&
              lastAdded
            ) {
              e.preventDefault();
              removeMark(lastAdded);
              return;
            }
            if (e.target !== scroller.current) return;
            if (["ArrowRight", "ArrowLeft"].includes(e.key)) {
              e.preventDefault();
              jump(page + (e.key === "ArrowRight" ? 1 : -1));
            }
          }}
          onScroll={(e) => {
            if (doc && restored.current && !pinching.current)
              recordScroll(e.currentTarget);
          }}
        >
          {pages}
        </div>
      </div>
      {references.preview}
      {note && (
        <Modal title={tr("便签批注")} close={() => setNoteId("")}>
          <p className="pdf-note-body">{note.body}</p>
          <Button onClick={() => removeMark(note)}>
            <Trash2 size={15} />
            {tr("删除便签")}
          </Button>
        </Modal>
      )}
      {compose && (
        <Modal
          title={tr(pens[compose.style].label)}
          close={() => setCompose(null)}
        >
          {compose.anchor.quote && (
            <blockquote>{compose.anchor.quote}</blockquote>
          )}
          <Field name={tr("批注内容")}>
            <textarea
              autoFocus
              value={compose.body}
              onChange={(e) => setCompose({ ...compose, body: e.target.value })}
            />
          </Field>
          <Button
            primary
            disabled={!compose.body.trim()}
            onClick={() =>
              saveMark(
                compose.anchor,
                compose.style,
                undefined,
                compose.body.trim(),
              )
            }
          >
            {tr("保存批注")}
          </Button>
        </Modal>
      )}
    </>
  );
}
function renderMarkdown(text: string, id: string) {
  const escaped: string[] = [];
  const protectedText = text.replace(
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^\n$]+?\$)/g,
    (m) => {
      const display = m.startsWith("$$") || m.startsWith("\\[");
      const n = display || m.startsWith("\\(") ? 2 : 1;
      escaped.push(
        katex.renderToString(m.slice(n, -n), {
          displayMode: display,
          throwOnError: false,
          trust: false,
        }),
      );
      return "ATLASFORMULA" + (escaped.length - 1) + "END";
    },
  );
  const html = md
    .render(protectedText)
    .replace(/ATLASFORMULA(\d+)END/g, (_, n) => escaped[Number(n)]);
  const root = new DOMParser().parseFromString(html, "text/html");
  root.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    if (!src.startsWith("data:image/"))
      img.src =
        "/api/v1/literature/assets/" +
        id +
        "/resource?path=" +
        encodeURIComponent(src);
  });
  return DOMPurify.sanitize(root.body.innerHTML);
}
function TextSource({
  identity,
  tab,
  info,
  pos,
  setPos,
  onPick,
  focus,
  openOther,
}: any) {
  const fmt = info.format,
    seq = pos.section || 0,
    parts = info.sections;
  const [part, err] = useLoad(
    () =>
      fmt === "image"
        ? Promise.resolve(null)
        : api("literature/assets/" + tab.asset + "/sections/" + seq),
    [tab.asset, seq, fmt],
  );
  const [source, S] = useState(false),
    [imgRegion, I] = useState(false),
    [imageError, IE] = useState(""),
    [find, F] = useState("");
  const scroll = useRef<HTMLDivElement>(null),
    body = useRef<HTMLDivElement>(null),
    start = useRef<number[]>(null),
    last = useRef("");
  const [compilation, Comp] = useState<any>(null),
    [buildError, BE] = useState("");
  useEffect(() => {
    if (fmt !== "tex") return;
    let live = true,
      timer: any;
    const check = async () => {
      try {
        const info = await api("literature/assets/" + tab.asset + "/build");
        if (!live) return;
        Comp(info);
        if (["queued", "running"].includes(info.status))
          timer = setTimeout(check, 750);
      } catch (e) {
        if (live) BE(e.message);
      }
    };
    check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [tab.asset, fmt, compilation?.id]);
  async function compile() {
    try {
      BE("");
      const b = await api(
        "literature/assets/" + tab.asset + "/compile",
        "POST",
        {},
      );
      Comp({ ...b, status: "queued" });
    } catch (e) {
      BE(e.message);
    }
  }
  const font = pos.font || 17,
    zoom = pos.zoom || 1;
  useEffect(() => {
    if (!part || !scroll.current) return;
    const id = tab.asset + ":" + seq;
    if (last.current !== id) {
      last.current = id;
      scroll.current.scrollTop = pos.scroll || 0;
    }
    if (focus?.fragment)
      body.current
        ?.querySelector("#" + CSS.escape(focus.fragment))
        ?.scrollIntoView();
    if (focus?.quote) {
      const walker = document.createTreeWalker(
        body.current,
        NodeFilter.SHOW_TEXT,
      );
      while (walker.nextNode()) {
        if (
          walker.currentNode.textContent?.includes(focus.quote.slice(0, 40))
        ) {
          walker.currentNode.parentElement.scrollIntoView({ block: "center" });
          break;
        }
      }
    }
  }, [part, focus]);
  function pick() {
    const s = window.getSelection();
    if (
      !s?.rangeCount ||
      !s.toString().trim() ||
      !body.current.contains(s.anchorNode)
    )
      return;
    const r = s.getRangeAt(0),
      el =
        r.startContainer.nodeType === 1
          ? (r.startContainer as Element)
          : r.startContainer.parentElement;
    const prefix = r.cloneRange();
    prefix.selectNodeContents(body.current);
    prefix.setEnd(r.startContainer, r.startOffset);
    const offset = prefix.toString().length;
    const node = el.closest("[data-cfi]"),
      prefixCFI = part?.data.base_cfi,
      idx = Array.from(r.startContainer.parentNode.childNodes).indexOf(
        r.startContainer as ChildNode,
      );
    const count = Array.from(r.startContainer.parentNode.childNodes)
      .slice(0, idx)
      .filter((n) => n.nodeType === 1).length;
    const path =
      prefixCFI && node
        ? "epubcfi(" +
          prefixCFI +
          "!" +
          node.getAttribute("data-cfi") +
          "/" +
          (count * 2 + 1) +
          ":" +
          r.startOffset +
          ")"
        : null;
    onPick({
      asset_id: tab.asset,
      section: seq,
      pdf_page_index: seq,
      key: part?.key,
      cfi: path,
      fragment: el.closest("[id]")?.id,
      start: offset,
      end: offset + s.toString().length,
      quote: s.toString(),
      prefix: prefix.toString().slice(-80),
      line: el.closest("[data-line]")?.getAttribute("data-line"),
      location: fmt,
      extractor: "atlas-structure-2",
    });
  }
  function point(e: any) {
    const b = e.currentTarget.getBoundingClientRect();
    return [
      clamp((e.clientX - b.left) / b.width),
      clamp((e.clientY - b.top) / b.height),
    ];
  }
  const headings = part?.data.headings || [];
  const asCode = source || fmt === "text" || fmt === "tex";
  const html = React.useMemo(
    () =>
      !part
        ? ""
        : fmt === "markdown"
          ? renderMarkdown(part.body, tab.asset)
          : DOMPurify.sanitize(part.data.html || "", {
              ADD_ATTR: ["data-cfi", "data-chapter", "target"],
            }),
    [part, fmt, tab.asset],
  );
  const sourceMarkup = useMemo(() => ({ __html: html }), [html]);
  function search() {
    if (!find) return;
    const nodes = body.current?.querySelectorAll(
      "p,div.source-line,h1,h2,h3,li",
    );
    const n = Array.from(nodes || []).find((e) =>
      e.textContent?.toLowerCase().includes(find.toLowerCase()),
    );
    n?.scrollIntoView({ block: "center" });
    if (n) {
      const range = document.createRange();
      range.selectNodeContents(n);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  return (
    <>
      <FloatingReadingTools>
        <div className="source-toolbar source-text-tools" data-pane-drag>
          {identity}
          {parts.length > 1 && (
            <select
              aria-label={tr("章节")}
              value={seq}
              onChange={(e) =>
                setPos({ section: Number(e.target.value), scroll: 0 })
              }
            >
              {parts.map((p) => (
                <option value={p.seq} key={p.seq}>
                  {p.seq + 1} · {p.title}
                </option>
              ))}
            </select>
          )}
          {headings.length > 0 && (
            <select
              aria-label={tr("文内目录")}
              value=""
              onChange={(e) => {
                const h = headings[Number(e.target.value)];
                const el = h.line
                  ? body.current?.querySelector(
                      '[data-line="' + h.line + '"]',
                    ) ||
                    Array.from(
                      body.current?.querySelectorAll("h1,h2,h3,h4") || [],
                    ).find((el) => el.textContent === h.title)
                  : body.current?.querySelector('[data-cfi="' + h.path + '"]');
                el?.scrollIntoView();
              }}
            >
              <option value="">{tr("文内目录")}</option>
              {headings.map((h, i) => (
                <option key={i} value={i}>
                  {h.title}
                </option>
              ))}
            </select>
          )}
          <button
            title={tr("缩小")}
            onClick={() =>
              setPos(
                fmt === "image"
                  ? { zoom: Math.max(0.25, zoom - 0.25) }
                  : { font: Math.max(12, font - 1) },
              )
            }
          >
            <Minus />
          </button>
          <button
            title={tr("放大")}
            onClick={() =>
              setPos(
                fmt === "image"
                  ? { zoom: Math.min(4, zoom + 0.25) }
                  : { font: Math.min(32, font + 1) },
              )
            }
          >
            <Plus />
          </button>
          {fmt === "image" ? (
            <button aria-pressed={imgRegion} onClick={() => I(!imgRegion)}>
              <Scan />
              {tr("框选")}
            </button>
          ) : (
            <>
              <span className="reader-search">
                {" "}
                <input
                  aria-label={tr("查找原文")}
                  placeholder={tr("查找原文")}
                  value={find}
                  onChange={(e) => F(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && search()}
                />
                <button title={tr("查找")} onClick={search}>
                  <Search />
                </button>
              </span>
            </>
          )}
          <ReaderOptions label={tr("阅读外观")} icon={SlidersHorizontal}>
            <label>
              {tr("行距")}{" "}
              <select
                value={pos.leading || 1.8}
                onChange={(e) => setPos({ leading: Number(e.target.value) })}
              >
                {[1.4, 1.8, 2.2].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              {tr("版心")}{" "}
              <select
                value={pos.measure || 900}
                onChange={(e) => setPos({ measure: Number(e.target.value) })}
              >
                {[580, 720, 900].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              {tr("主题")}{" "}
              <select
                value={pos.theme || "system"}
                onChange={(e) => setPos({ theme: e.target.value })}
              >
                <option value="system">{tr("工作台")}</option>
                <option value="paper">{tr("纸色")}</option>
                <option value="night">{tr("夜读")}</option>
              </select>
            </label>
          </ReaderOptions>
          {["markdown", "tex"].includes(fmt) && (
            <ReaderOptions label={tr("更多阅读工具")} icon={Ellipsis}>
              {" "}
              {fmt === "markdown" && (
                <button onClick={() => S(!source)}>
                  {source ? tr("排版") : tr("源码")}
                </button>
              )}
              {fmt === "tex" && (
                <>
                  <button onClick={() => openOther("pdf")}>
                    {tr("配套 PDF")}
                  </button>
                  <button
                    disabled={["queued", "running"].includes(
                      compilation?.status,
                    )}
                    onClick={compile}
                  >
                    {tr("编译此版本")}
                  </button>
                  {compilation?.status && (
                    <small>
                      {compilation.status === "succeeded"
                        ? tr("已编译")
                        : compilation.status === "failed"
                          ? tr("编译失败")
                          : tr("编译中")}
                    </small>
                  )}
                </>
              )}
            </ReaderOptions>
          )}
        </div>
      </FloatingReadingTools>
      <ErrorLine
        text={
          err ||
          imageError ||
          buildError ||
          (compilation?.status === "failed" ? compilation.log : "")
        }
      />
      <div
        className="article-scroll"
        ref={scroll}
        tabIndex={0}
        onScroll={(e) =>
          setPos({
            scroll: e.currentTarget.scrollTop,
            x: e.currentTarget.scrollLeft,
          })
        }
      >
        {fmt === "image" ? (
          <div
            className="image-sheet"
            style={{ width: zoom * 100 + "%" }}
            onPointerDown={(e) => {
              if (e.button !== 0 || e.ctrlKey || !e.isPrimary) return;
              start.current = point(e);
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onLostPointerCapture={() => { start.current = null; }}
            onPointerMove={(e) => {
              if (start.current && !imgRegion && e.buttons === 1 && scroll.current) {
                scroll.current.scrollLeft -= e.movementX;
                scroll.current.scrollTop -= e.movementY;
              }
            }}
            onPointerUp={(e) => {
              if (!imgRegion || !start.current || e.button !== 0) return;
              const a = start.current,
                b = point(e);
              const anchor = {
                asset_id: tab.asset,
                pdf_page_index: 0,
                section: 0,
                quote: "",
                rects: [
                  [
                    Math.min(a[0], b[0]),
                    Math.min(a[1], b[1]),
                    Math.max(a[0], b[0]),
                    Math.max(a[1], b[1]),
                  ],
                ],
                location: "image-region",
                extractor: "original pixels",
              };
              const im = e.currentTarget.querySelector("img");
              if (im) capturePreview(im, anchor.rects[0], anchor);
              onPick(anchor);
              start.current = null;
            }}
          >
            <img
              src={fileUrl(tab.asset)}
              alt={tab.filename}
              draggable={false}
              onError={() => IE("原始图片无法解码")}
            />
            {focus?.rects?.map((r, i) => (
              <i
                className="highlight"
                key={i}
                style={{
                  left: r[0] * 100 + "%",
                  top: r[1] * 100 + "%",
                  width: (r[2] - r[0]) * 100 + "%",
                  height: (r[3] - r[1]) * 100 + "%",
                }}
              />
            ))}
          </div>
        ) : (
          <div
            className={
              "reading-paper " +
              (fmt === "epub" ? "epub-paper " : "reflow-paper ") +
              (pos.theme || "system")
            }
            lang={contentLanguage(part?.body || part?.data?.html || "")}
            ref={body}
            style={{
              fontSize: font,
              lineHeight:
                pos.leading ||
                (contentLanguage(part?.body || part?.data?.html || "") ===
                "zh-CN"
                  ? 30 / 17
                  : 28 / 17),
              maxWidth: pos.measure || 900,
            }}
            onMouseUp={pick}
            onTouchEnd={pick}
            onErrorCapture={() => IE("有图片未包含在本地快照中")}
            onClick={(e) => {
              const a = (e.target as Element).closest("a[data-chapter]");
              if (a) {
                e.preventDefault();
                const target = parts.find(
                  (x) => x.key === a.getAttribute("data-chapter"),
                );
                if (target) setPos({ section: target.seq, scroll: 0 });
                const frag = a.getAttribute("href")?.slice(1);
                if (frag)
                  setTimeout(
                    () =>
                      body.current
                        ?.querySelector("#" + CSS.escape(frag))
                        ?.scrollIntoView(),
                    120,
                  );
              }
            }}
          >
            {part?.data.degraded?.length > 0 && (
              <small>
                {tr("保留原件 · 此处省略")} {part.data.degraded.join("、")}
              </small>
            )}
            {asCode ? (
              part?.body.split("\n").map((line, i) => (
                <div key={i} data-line={i + 1} className="source-line">
                  <small aria-hidden>{i + 1}</small>
                  <code>{line || " "}</code>
                </div>
              ))
            ) : (
              <div dangerouslySetInnerHTML={sourceMarkup} />
            )}
          </div>
        )}
      </div>
    </>
  );
}
export function ArticleReader({
  tab,
  bar,
  inlineNotes,
  getPos,
  setPos,
  onPick,
  selection,
  ask,
  act,
  refresh,
  focus,
  openOther,
  savePdf,
  closePane,
}: any) {
  const desk = useDesk();
  const [info, err] = useLoad(
    // PDF.js provides the native outline. The text-source endpoint can
    // otherwise load hundreds of redundant section records under a DB lock.
    () => /\.pdf$/i.test(tab.filename) ? Promise.resolve(null) :
      api("literature/assets/" + tab.asset + "/outline"),
    [tab.asset, tab.state],
  );
  const [note, N] = useState(false),
    [body, B] = useState(
      () => localStorage.getItem("atlas-evidence-note:" + tab.asset) || "",
    ),
    [color, C] = useState("#ead17988"),
    [notice, T] = useState("");
  const fileSurface = useFileSurface(tab.filename);
  const fmt = info?.format || (/\.pdf$/i.test(tab.filename) ? "pdf" : "");
  const [pdfPick, setPdfPick] = useState<any>(null);
  const [notePick, setNotePick] = useState<any>(null);
  const sel =
    fmt === "pdf"
      ? pdfPick
      : selection?.locator?.asset_id === tab.asset
        ? selection.locator
        : null;
  function pickPdf(value: any) {
    if (pdfPick && pdfPick !== value) previews.delete(pdfPick);
    setPdfPick(value);
    onPick(value, value ? previews.get(value) : undefined);
  }
  async function anchor() {
    return api("anchors", "POST", { ...sel, color });
  }
  const image = sel && previews.get(sel);
  function insertExcerpt(pick: any, kind = pick.quote ? "text" : "region", label = "") {
    if (inlineNotes) {
      setNotePick(pick);
      N(true);
      return;
    }
    act(async () => {
      const excerpt = await api("literature/works/" + tab.work + "/note-excerpts", "POST", {locator:pick, kind, label});
      const name = {equation:"Equation", figure:"Figure", table:"Table"}[kind];
      queueExcerpt(desk.key, tab.work, {...excerpt, label:name ? [name,label].filter(Boolean).join(" ") : "Source excerpt"});
      desk.documentTarget({ id: tab.work, kind: "work", title: tab.title, version: tab.version, asset: tab.asset });
      desk.tab("notes");
    });
  }
  function askSelection(pick: any, withImage: boolean) {
    const crop = withImage ? previews.get(pick) : undefined;
    act(async () => {
      if (withImage && !crop) throw new Error(tr("请等当前页加载后重新框选。"));
      const a = await api("anchors", "POST", { ...pick, color });
      ask({
        text: pick.quote || tr(withImage ? "讨论所选图像区域" : "讨论所选区域"),
        anchors: [a.id],
        locator: pick,
        consent: true,
        image: crop,
      });
    });
  }
  const evidenceActions: ToolbarAction[] = [
    {
      id: "source-note",
      group: "end",
      label: "引用到笔记",
      icon: StickyNote,
      extra: true,
      disabled: !sel,
      run: () => fmt === "pdf" || sel?.quote ? insertExcerpt(sel) : N(true),
    },
    {
      id: "ask",
      group: "end",
      label: "问助手",
      icon: MessageSquare,
      extra: true,
      disabled: !sel,
      run: () => askSelection(sel, !!image),
    },
    {
      id: "ask-image",
      group: "end",
      label: "带图提问",
      icon: ImageIcon,
      extra: true,
      disabled: !image,
      run: () => askSelection(sel, true),
    },
  ];
  const annotationTools = (
    <div className="evidence-bar">
      {sel && <span>{sel.quote?.slice(0, 38) || tr("已框选区域")}</span>}
      <select
        aria-label={tr("高亮颜色")}
        value={color}
        onChange={(e) => C(e.target.value)}
      >
        <option value="#ead17988">{tr("金色")}</option>
        <option value="#8eb59a88">{tr("绿色")}</option>
        <option value="#94b8e088">{tr("蓝色")}</option>
      </select>
      <button
        disabled={!sel}
        title={tr("保存高亮")}
        onClick={() =>
          act(async () => {
            const a = await anchor();
            await api("annotations", "POST", {
              anchor_id: a.id,
              body: "",
              color,
            });
            T("已保存高亮");
            refresh();
          })
        }
      >
        <Highlighter />
      </button>
      {evidenceActions
        .filter((a) => a.id !== "ask-image" || image)
        .map((a) => (
          <button
            key={a.id}
            disabled={a.disabled}
            title={tr(a.label)}
            onClick={a.run}
          >
            <a.icon />
          </button>
        ))}
    </div>
  );
  const identity = (
    <>
      {bar?.title ? <FileTitle title={bar.title} /> : <div
        className="source-identity"
        title={
          tab.title + " · " + tab.filename + " · " + versionLabel(tab.label)
        }
      >
        <strong>{tab.filename}</strong>
        <span>{versionLabel(tab.label)}</span>
      </div>}
      {bar?.actions}
      <a
        href={fileUrl(tab.asset)}
        download={tab.filename}
        title={tr("下载原件")}
        aria-label={tr("下载原件")}
      >
        <Download size={14} />
      </a>
      {closePane && (
        <button
          type="button"
          data-close-pane
          title={tr("关闭此窗格")}
          aria-label={tr("关闭此窗格")}
          onClick={closePane}
        >
          <X size={15} />
        </button>
      )}
    </>
  );
  return (
    <div
      className="article-reader"
      {...(fmt === "pdf" ? {} : fileSurface)}
      data-asset={tab.asset}
      data-version={tab.version}
      onContextMenu={e => {
        if (e.defaultPrevented || !ask || !tab.work || (e.target as Element).closest(
          "a,button,input,select,textarea,.cm-editor,[contenteditable=true],.source-toolbar,[role=menu]",
        )) return;
        const origin = e.currentTarget;
        const quote = selectedText(origin);
        e.preventDefault();
        e.stopPropagation();
        desk.setMenu({origin, x:e.clientX, y:e.clientY, actions:[
          ...(quote ? [{label:tr("复制"),run:()=>void navigator.clipboard.writeText(quote)}] : []),
          {label:tr("发送到 AI 对话"),run:()=>ask(quote
            ? {text:tab.filename+"\n"+quote,consent:true}
            : {originals:[{asset_id:tab.asset,work_id:tab.work,version_id:tab.version,name:tab.filename}]})},
        ]});
      }}
    >
      <ErrorLine text={err} />
      {fmt === "pdf" ? (
        <PdfSource
          {...{
            bar,
            evidenceActions,
            ask,
            askSelection,
            insertExcerpt,
            savePdf,
            closePane,
            tab,
            getPos,
            setPos,
            focus,
            act,
            refresh,
          }}
          selection={pdfPick}
          onPick={pickPdf}
          editingNote={note}
        />
      ) : fmt === "file" ? (
        <FilePreview name={tab.filename} target={{ kind: "asset", id: tab.asset }}
          bar={{ title: tab.filename, ...bar, close: closePane }} download={fileUrl(tab.asset)} />
      ) : info ? (
        <TextSource
          {...{ identity, tab, info, pos: getPos(), setPos, onPick, focus, openOther }}
        />
      ) : (
        <FloatingReadingTools>
          <div className="source-toolbar" data-pane-drag>{identity}</div>
        </FloatingReadingTools>
      )}
      {info?.jobs
        ?.filter((j) => j.kind === "ocr" && j.status !== "succeeded")
        .map((j) => (
          <small className="source-status" key={j.id}>
            OCR · {j.error || j.status}
          </small>
        ))}
      {fmt !== "pdf" && sel && annotationTools}
      {notice && <small role="status">{tr(notice)}</small>}
      {note && (
        <Modal title={tr("带来源的笔记")} close={() => N(false)}>
          <blockquote>{(notePick || sel)?.quote || tab.filename}</blockquote>
          <Field name={tr("我的笔记")}>
            <textarea
              value={body}
              onChange={(e) => {
                B(e.target.value);
                localStorage.setItem(
                  "atlas-evidence-note:" + tab.asset,
                  e.target.value,
                );
              }}
            />
          </Field>
          <Button
            primary
            disabled={!body.trim()}
            onClick={() =>
              act(async () => {
                const a = notePick ? await api("anchors", "POST", { ...notePick, color }) : await anchor();
                await api("notes", "POST", {
                  title: body.slice(0, 48),
                  body,
                  anchor_ids: [a.id],
                  targets: [tab.work],
                });
                B("");
                localStorage.removeItem("atlas-evidence-note:" + tab.asset);
                N(false);
                setNotePick(null);
                T("已保存带来源笔记");
                refresh();
              })
            }
          >
            {tr("保存笔记")}
          </Button>
        </Modal>
      )}
    </div>
  );
}
