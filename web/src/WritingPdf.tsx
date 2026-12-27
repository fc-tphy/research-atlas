import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Minus,
  Plus,
  ScanLine,
  Scan,
  Search,
  ExternalLink,
  RotateCw,
  Download,
  FileText,
  Files,
  File,
  X,
} from "lucide-react";
import { TextLayer, type PageViewport, type PDFDocumentProxy } from "pdfjs-dist";
import { replacePdfText, usePdfTextSelection } from "./pdfTextSelection";
import "./reader.css";
import { usePdfChat } from "./pdfChat";
import { WritingTools } from "./WritingTools";
import {
  acquireSourceFile,
  pdfFrame,
  publishPdfFrame,
  pdfPixelRatio,
} from "./pdfDocument";
import { useWritingPages } from "./useWritingPages";
import { usePdfRasterWidth } from "./usePdfRasterWidth";
import { pageCopyActions } from "./MenuOptions";
import { usePdfSurface } from "./appearance";
import { tr, occurrences, outputPdfName } from "./writingUtils";
import { pdfSearchBounds, pdfWordBounds, syncPage, pdfHint } from "./writingSyncText";

function markerBounds(layout, mark, layer: HTMLElement) {
  if (!layout || !mark || layout.page !== mark.page) return null;
  const { view, top } = layout;
  if (mark.hint && layer) {
    const word = pdfWordBounds(layer, view, mark.hint, view.convertToViewportPoint(mark.x, top - mark.y));
    if (word) return word;
  }
  if (mark.box) {
    const [x, y, w, h] = mark.box;
    const [a, b, c, d] = view.convertToViewportRectangle([
      x,
      top - y,
      x + w,
      top - y - h,
    ]);
    return {
      left: Math.min(a, c),
      top: Math.min(b, d),
      width: Math.abs(c - a),
      height: Math.abs(d - b),
      transform: "none",
    };
  }
  const [left, y] = view.convertToViewportPoint(mark.x, top - mark.y);
  return { left, top: y, width: undefined, height: undefined };
}

export function WritingPdf({ pdf, storage, focus, linkPage, locate, report, actions }) {
  const area = useRef<HTMLDivElement>(null);
  const [loaded, D] = useState<{url: string; doc: PDFDocumentProxy}>(),
    [query, Q] = useState(""),
    [find, F] = useState(false),
    [hits, H] = useState<any[]>([]),
    [idx, I] = useState(0);
  const [mark, M] = useState<any>();
  const url = pdf && "/api/v1/builds/" + pdf.id + "/pdf";
  const doc = loaded?.doc;
  const currentBuild = !!doc && loaded.url === url;
  const retained = useRef<(() => void) | null>(null);
  const filename = pdf ? pdf.path || outputPdfName(pdf.entry) : "";
  const surface = usePdfSurface(filename);
  const crop = usePdfChat(filename, pdf?.id, report);
  const located = useRef(null);
  const pendingFocus = useRef(null);
  const lastLink = useRef(null);
  const {
    pages,
    height,
    single,
    setSingle,
    page,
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
  } = useWritingPages(area, doc, storage);
  const rasterWidth = usePdfRasterWidth(pageWidth, layout ? doc : undefined, zoom, rotate);
  // A rebuild changes the URL, not the reader. Hold the previous document
  // until its replacement can be laid out, including on slow or failed loads.
  useEffect(() => () => {
    retained.current?.();
    retained.current = null;
  }, []);
  useEffect(() => {
    if (!url) {
      retained.current?.();
      retained.current = null;
      D(undefined);
      return;
    }
    let dead = false;
    let adopted = false;
    const { file: task, release } = acquireSourceFile(url);
    task.promise
      .then(async (o) => {
        if (dead) return;
        const first = await o.getPage(1);
        if (!dead) {
          const view = first.getViewport({ scale: 1 });
          // On rebuild use already measured sheet sizes as estimates. Resetting
          // landscape pages to portrait and measuring them again moves the text
          // twice even when the document has not changed at all.
          const ratio = view.height / view.width;
          measure((old) => {
            if (old.get(1) !== ratio) return new Map([[1, ratio]]);
            if (![...old.keys()].some(n => n > o.numPages)) return old;
            return new Map([...old].filter(([n]) => n <= o.numPages));
          });
          retained.current?.();
          retained.current = release;
          adopted = true;
          D({ url, doc: o });
          H([]);
          M(null);
        }
      })
      .catch((e) => {
        if (!adopted) release();
        if (!dead) report(e.message);
      });
    return () => {
      dead = true;
      if (!adopted) release();
    };
  }, [url]);
  function change(n: number) {
    pendingFocus.current = null;
    jump(n);
    M(null);
  }
  const switchMode = single
    ? tr("Switch to continuous scrolling", "切换到连续滚动")
    : tr("Switch to single page", "切换到单页");
  useEffect(() => {
    if (currentBuild && focus?.build === pdf?.id && focus?.page <= doc.numPages) {
      const show = (position) => {
        if (pendingFocus.current !== focus) return;
        jump(position.page);
        M(position === focus ? focus : { ...focus, box: undefined, ...position });
      };
      pendingFocus.current = focus;
      if (focus.hint && (focus.alternatives?.length || focus.box?.[3] > 50)) {
        syncPage(doc, focus).then(show, () => show(focus));
      } else {
        show(focus);
      }
    } else if (!focus) {
      M((old) => (old?.build ? null : old));
    }
    return () => {
      pendingFocus.current = null;
    };
  }, [focus, doc, currentBuild, pdf?.id]);
  useEffect(() => {
    // A link is a one-shot navigation. A subsequent compile should not
    // rewind a reader that has scrolled away from that link.
    if (currentBuild && linkPage && lastLink.current !== linkPage) {
      lastLink.current = linkPage;
      change(linkPage.page);
    }
  }, [doc, linkPage, currentBuild]);
  useEffect(() => {
    let dead = false;
    H([]);
    I(0);
    M((old) => (old?.query ? null : old));
    if (!doc || !query.trim()) return;
    const timer = setTimeout(async () => {
      let matches = [];
      try {
        for (let n = 1; n <= doc.numPages && !dead; n++) {
          const p = await doc.getPage(n),
            text = await p.getTextContent();
          let ordinal = 0;
          for (const x of text.items) {
            if (!("str" in x) || !x.str) continue;
            const count = occurrences(x.str, query, false).length;
            for (let j = 0; j < count; j++)
              matches.push({
                page: n,
                query,
                ordinal: ordinal++,
                x: x.transform[4],
                y: p.view[3] - x.transform[5],
              });
          }
        }
        if (!dead && matches.length) {
          H(matches);
          jump(matches[0].page);
          M(matches[0]);
        }
      } catch (e) {
        if (!dead) report(e.message);
      }
    }, 200);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [doc, query]);
  function navigateHit(delta: number) {
    if (!hits.length) return;
    const i = (idx + delta + hits.length) % hits.length;
    I(i);
    jump(hits[i].page);
    M(hits[i]);
  }
  function closeSearch() {
    F(false);
    Q("");
    area.current?.focus({ preventScroll: true });
  }
  if (!pdf)
    return (
      <>
        <div className="wa-bar wa-pdf-tools" data-pane-drag>{actions}</div>
        <div className="wa-blank">
          <FileText size={34} strokeWidth={1.2} />
          <span>
            {tr("Compile to preview your PDF", "编译后可在这里预览 PDF")}
          </span>
        </div>
      </>
    );
  return (
    <>
      <div
        className="wa-bar wa-pdf-tools"
        data-pane-drag
        onMouseDown={(e) => {
          const sel = window.getSelection();
          if (
            !sel?.isCollapsed &&
            area.current?.contains(sel?.anchorNode) &&
            (e.target as Element).closest("button")
          )
            e.preventDefault();
        }}
      >
        <button
          data-atlas-navigation title={tr("Previous page", "上一页")}
          disabled={page <= 1}
          onClick={() => change(page - 1)}
        >
          <ArrowUp />
        </button>
        <input
          key={page}
          type="number"
          min={1}
          max={doc?.numPages || 1}
          defaultValue={page}
          aria-label={tr("Page", "页码")}
          onBlur={(e) => {
            if (+e.target.value !== page) change(+e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
        <span>/ {doc?.numPages}</span>
        <button
          data-atlas-navigation title={tr("Next page", "下一页")}
          disabled={!doc || page >= doc.numPages}
          onClick={() => change(page + 1)}
        >
          <ArrowDown />
        </button>
        <WritingTools label={tr("PDF tools", "PDF 工具")} primary={<>
          <button
            data-atlas-navigation title={tr("Zoom out", "缩小")}
            onClick={() => Z(Math.max(0.4, zoom - 0.15))}
          >
            <Minus />
          </button>
          <button
            data-atlas-navigation title={tr("Zoom in", "放大")}
            onClick={() => Z(Math.min(4, zoom + 0.15))}
          >
            <Plus />
          </button>
          <button
            title={tr("Select a region", "框选区域")}
            aria-label={tr("Select a region", "框选区域")}
            aria-pressed={crop.active}
            disabled={!doc}
            onClick={crop.toggle}
          >
            <Scan />
          </button>
        </>}>
          <button
            data-atlas-navigation
            className="wa-page-mode"
            aria-label={switchMode}
            title={switchMode}
            disabled={!doc}
            onClick={() => setSingle(!single)}
          >
            {single ? <File /> : <Files />}
          </button>
          <button data-atlas-navigation title={tr("Fit width", "适合页宽")} onClick={() => Z(1)}>
            <ScanLine />
          </button>
          <button
            data-atlas-navigation title={tr("Rotate", "旋转")}
            onClick={() => R((rotate + 90) % 360)}
          >
            <RotateCw />
          </button>
          <button
            data-atlas-navigation title={tr("Find in PDF", "搜索 PDF")}
            onClick={() => {
              F(!find);
              Q("");
            }}
          >
            <Search />
          </button>
          <a
            href={url}
            download={outputPdfName(pdf.entry)}
            title={tr("Download PDF", "下载 PDF")}
          >
            <Download />
          </a>
          <a
            href={url + "#page=" + page}
            target="_blank"
            rel="noopener"
            title={tr("Open independently", "单独阅读")}
          >
            <ExternalLink />
          </a>
        </WritingTools>
        {actions}
      </div>
      {find && (
        <div
          className="wa-file-find"
          role="search"
          aria-label={tr("Find in PDF", "搜索 PDF")}
        >
          <div>
            <input
              autoFocus
              value={query}
              onChange={(e) => Q(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent.isComposing ||
                  !["Enter", "Escape"].includes(e.key)
                )
                  return;
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Escape") closeSearch();
                else navigateHit(e.shiftKey ? -1 : 1);
              }}
              placeholder={tr("Find in PDF", "搜索 PDF")}
            />
            <span role="status">
              {query && (hits.length ? idx + 1 : 0) + " / " + hits.length}
            </span>
            <button
              title={tr("Previous match (Shift+Enter)", "上一处 (Shift+Enter)")}
              disabled={!hits.length}
              onClick={() => navigateHit(-1)}
            >
              <ArrowUp />
            </button>
            <button
              title={tr("Next match (Enter)", "下一处 (Enter)")}
              disabled={!hits.length}
              onClick={() => navigateHit(1)}
            >
              <ArrowDown />
            </button>
            <button
              title={tr("Close search (Esc)", "关闭查找 (Esc)")}
              onClick={closeSearch}
            >
              <X />
            </button>
          </div>
        </div>
      )}
      {surface.element}
      <div
        ref={area}
        {...surface.props}
        className="wa-pages"
        data-mode={single ? "single" : "continuous"}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (!single || !doc || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
          const delta = ["PageDown", "ArrowRight"].includes(e.key)
            ? 1
            : ["PageUp", "ArrowLeft"].includes(e.key) ? -1 : 0;
          if (!delta) return;
          e.preventDefault();
          if (page + delta >= 1 && page + delta <= doc.numPages) change(page + delta);
        }}
        data-chat-crop={crop.active || undefined}
        onPointerDownCapture={(e) => {
          crop.down(e);
          // The location tint must never mask a fresh text selection.
          if (mark) M(null);
        }}
        onScroll={() => sample()}
      >
        {layout && (
          <div
            className="wa-stack"
            aria-busy={!currentBuild}
            style={{
              width: "calc(" + pageWidth + "px * var(--pdf-pinch, 1))",
              height: "calc(" + height + "px * var(--pdf-pinch, 1))",
            }}
          >
            {pages.map((i) => (
              <WritingSheet
                key={i}
                page={i + 1}
                doc={doc}
                area={area}
                top={layout.tops[i]}
                height={layout.heights[i]}
                pageWidth={pageWidth}
                rasterWidth={rasterWidth}
                rotate={rotate}
                onSize={onSize}
                change={change}
                report={report}
                locate={currentBuild ? locate : undefined}
                onMenu={(e, reveal) => crop.menu(e, [
                  ...(currentBuild ? [{label:tr("Reveal in TeX", "定位到 TeX 源码"),run:reveal}] : []),
                  {label:tr("Fit width", "适合页宽"),run:()=>Z(1)},
                  ...pageCopyActions(filename, i+1),
                ], quote => {Q(quote); F(true);})}
                pinching={pinching}
                located={located}
                sample={sample}
                mark={mark?.page === i + 1 ? mark : null}
              />
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function WritingSheet({
  page,
  doc,
  area,
  top,
  height,
  pageWidth,
  rasterWidth,
  rotate,
  onSize,
  change,
  report,
  locate,
  onMenu,
  pinching,
  located,
  sample,
  mark,
}) {
  const sheet = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null);
  usePdfTextSelection(sheet, true);
  const [layout, L] = useState<any>(),
    [firstView, showFirst] = useState<PageViewport>(),
    [links, A] = useState<any[]>([]),
    [pos, setPos] = useState<React.CSSProperties>(null),
    [boxes, setBoxes] = useState<React.CSSProperties[]>([]);
  const sheetView: PageViewport | undefined = layout?.view ?? firstView;
  useEffect(() => {
    const surface = canvas.current;
    return () => {
      if (surface && !surface.closest("[data-switch-hold]"))
        surface.width = surface.height = 0;
    };
  }, []);
  useEffect(() => {
    if (!doc || !canvas.current) return;
    let scratch: HTMLCanvasElement | undefined;
    const glyphStream = new AbortController();
    let dead = false,
      task;
    (async () => {
      const p = await doc.getPage(page);
      if (dead || !canvas.current) return;
      const base = p.getViewport({ scale: 1 });
      onSize(page, base.height / base.width);
      const rotation = (p.rotate + rotate) % 360;
      const scale = rasterWidth / p.getViewport({ scale: 1, rotation }).width;
      const view = p.getViewport({ scale, rotation });
      // Keep the current sheet in place while dragging a divider. Cancelled
      // renders must never clear the live canvas or publish stale link bounds.
      const ratio = pdfPixelRatio(view);
      let frame = pdfFrame(
        Math.ceil(view.width * ratio),
        Math.ceil(view.height * ratio),
      );
      scratch = frame;
      const top = p.view[3];
      task = p.render({
        canvas: frame,
        viewport: view,
        transform: [ratio, 0, 0, ratio, 0, 0],
      });
      const next = document.createElement("div");
      next.className = "textLayer";
      // Cancel at the stream boundary. TextLayer.cancel() can invalidate
      // the reader while its last resolved chunk is still being processed.
      const text = new TextLayer({
        textContentSource: p
          .streamTextContent()
          .pipeThrough(new TransformStream(), {
            signal: glyphStream.signal,
          }),
        viewport: view,
        container: next,
      });
      const [, annotations] = await Promise.all([
        task.promise.then(() => {
          const surface = canvas.current;
          if (dead || painted.current || !surface || mark) return;
          publishPdfFrame(surface, frame);
          frame = surface;
          scratch = undefined;
          frame.style.width = view.width + "px";
          frame.style.height = view.height + "px";
          showFirst(view);
        }),
        p.getAnnotations().catch(() => []),
        text.render().catch(() => next.replaceChildren()),
      ]);
      if (dead || !canvas.current) return;
      showFirst(undefined);
      L({ view, top, page, doc, frame, next, sourcePage: p });
      scratch = undefined;
      A(
        annotations
          .filter(
            (a) => a.subtype === "Link" && (a.dest || /^https?:/i.test(a.url)),
          )
          .map((a) => {
            const [x, y, X, Y] = view.convertToViewportRectangle(a.rect);
            return {
              ...a,
              style: {
                left: Math.min(X, x),
                top: Math.min(Y, y),
                width: Math.abs(X - x),
                height: Math.abs(Y - y),
              },
            };
          }),
      );
    })()
      .catch((e) => {
        if (!dead) report(e.message);
      })
      .finally(() => {
        if (scratch) scratch.width = scratch.height = 0;
      });
    return () => {
      dead = true;
      task?.cancel();
      glyphStream.abort();
    };
  }, [doc, page, rasterWidth, rotate, onSize]);
  const sourcePage = layout?.sourcePage;
  useEffect(
    () => () => {
      sourcePage?.cleanup();
    },
    [sourcePage],
  );
  const painted = useRef<typeof layout>(null);
  useLayoutEffect(() => {
    if (!layout || !canvas.current || painted.current === layout) return;
    const { view, frame, next } = layout;
    const c = canvas.current;
    publishPdfFrame(c, frame);
    c.style.width = view.width + "px";
    c.style.height = view.height + "px";
    const live = layer.current;
    live.style.cssText = next.style.cssText;
    live.style.setProperty(
      "--total-scale-factor",
      String(view.scale * view.userUnit),
    );
    live.style.setProperty("--scale-factor", String(view.scale));
    live.dataset.mainRotation = next.dataset.mainRotation || "0";
    const previous = painted.current;
    replacePdfText(
      live,
      next,
      previous?.doc === layout.doc && previous.page === layout.page,
    );
    painted.current = layout;
  }, [layout]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || pinching.current || layout?.doc !== doc || layout?.page !== page)
      return;
    const regions =
      mark?.query && mark.page === page
        ? pdfSearchBounds(layer.current, layout.view, mark.query)
        : [];
    setBoxes(regions);
    const bounds =
      regions[mark?.ordinal] ?? markerBounds(layout, mark, layer.current);
    setPos(bounds);
    if (bounds && mark !== located.current) {
      const x = bounds.left + (bounds.width || 0) / 2;
      const y = bounds.top + (bounds.height || 0) / 2;
      const rect = sheet.current.getBoundingClientRect();
      const viewport = el.getBoundingClientRect();
      el.scrollLeft += rect.left - viewport.left + x - el.clientWidth / 2;
      el.scrollTop += rect.top - viewport.top + y - el.clientHeight / 2;
      located.current = mark;
      // Centring near a page boundary can leave the preceding sheet at
      // the viewport's sampling point. Keep the actual destination selected.
      sample(page);
    }
  }, [layout, mark]);
  function revealAt(clientX: number, clientY: number) {
    const hint = pdfHint(layer.current, clientX, clientY);
    const rect = canvas.current.getBoundingClientRect(),
      [x, y] = layout.view.convertToPdfPoint(
        ((clientX - rect.left) * layout.view.width) / rect.width,
        ((clientY - rect.top) * layout.view.height) / rect.height,
      );
    return () => locate?.({ x, y: layout.top - y, page }, hint);
  }
  return (
    <div
      ref={sheet}
      className="wa-sheet"
      data-pdf-sheet=""
      data-page={page}
      aria-busy={layout?.doc !== doc}
      style={{
        top: "calc(" + top + "px * var(--pdf-pinch, 1))",
        height: "calc(" + height + "px * var(--pdf-pinch, 1))",
      }}
      onContextMenu={e => {
        if (layout?.doc === doc && layout?.page === page)
          onMenu(e, revealAt(e.clientX, e.clientY));
      }}
      onDoubleClick={(e) => {
        if (
          !layout ||
          layout.doc !== doc ||
          layout.page !== page ||
          e.button ||
          e.shiftKey ||
          (e.target as Element).closest("a")
        )
          return;
        revealAt(e.clientX, e.clientY)();
      }}
    >
      <div
        className="wa-paint"
        style={
          sheetView && {
            transform: `scale(calc(var(--pdf-pinch, 1) * ${pageWidth / sheetView.width}))`,
          }
        }
      >
        <canvas
          ref={canvas}
          width={0}
          height={0}
          style={{ visibility: sheetView ? "visible" : "hidden" }}
        />
        {boxes.map(
          (box, i) =>
            box &&
            i !== mark?.ordinal && (
              <i
                key={i}
                className="wa-pdf-hit"
                style={box}
                aria-hidden="true"
              />
            ),
        )}
        {pos && <i className="wa-target" style={pos} aria-hidden="true" />}
        <div
          className="textLayer"
          ref={layer}
          aria-label={tr(
            "PDF text · Double-click to locate source",
            "PDF 文字 · 双击定位源码",
          )}
        />
        {layout?.doc === doc && links.map((a) => (
          <a
            key={a.id}
            draggable={false}
            style={a.style}
            href={a.url || "#"}
            target="_blank"
            rel="noopener noreferrer"
            onClick={async (e) => {
              const selection = window.getSelection();
              if (
                selection &&
                !selection.isCollapsed &&
                layer.current?.contains(selection.anchorNode)
              ) {
                e.preventDefault();
                return;
              }
              if (!a.dest) return;
              e.preventDefault();
              const d =
                typeof a.dest === "string"
                  ? await doc.getDestination(a.dest)
                  : a.dest;
              if (d?.length) {
                const n =
                  typeof d[0] === "number"
                    ? d[0]
                    : await doc.getPageIndex(d[0]);
                change(n + 1);
              }
            }}
          />
        ))}
      </div>
    </div>
  );
}
