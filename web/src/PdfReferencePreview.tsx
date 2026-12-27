import { canStartDrag } from "./primaryDrag";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import { t } from "./locale";
import {
  type Reference,
  type ReferencePreview,
  resolveReference,
} from "./pdfReferences";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import type { ReadingNavigation } from "./pdfNavigation";

type Card = { hit: Reference; x: number; y: number; result?: ReferencePreview };
type Point = { x: number; y: number };
const inside = (value: number, available: number) =>
  Math.max(8, Math.min(value, available - 8));
export function useReferencePreview(
  doc: PDFDocumentProxy,
  jump: (page: number, y: number, centered: boolean) => void,
  navigation?: ReadingNavigation,
  cite?: (result: ReferencePreview) => void,
  findSource?: (query: string) => void,
) {
  const [card, setCard] = useState<Card | null>(null);
  const [pinned, pin] = useState(false),
    [large, enlarge] = useState(false);
  const [height, setHeight] = useState(230),
    box = useRef<HTMLElement>(null);
  const [position, place] = useState<Point | null>(null);
  const drag = useRef<{
    id: number;
    pointer: Point;
    origin: Point;
    moved: boolean;
  } | null>(null);
  const job = useRef<AbortController | null>(null),
    key = useRef("");
  const showTimer = useRef<ReturnType<typeof setTimeout>>(undefined),
    hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const origin = useRef<Card | null>(null);
  const hideDelay = useRef(0);
  const lastDistance = useRef(Infinity);
  const cache = useRef(new Map<string, ReferencePreview>());
  function stop() {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
    showTimer.current = undefined;
    hideTimer.current = undefined;
    job.current?.abort();
    job.current = null;
    key.current = "";
  }
  function close() {
    stop();
    setCard(null);
    origin.current = null;
    lastDistance.current = Infinity;
    drag.current = null;
    place(null);
    pin(false);
    enlarge(false);
  }
  function hold() {
    clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
  }
  function stay() {
    hold();
    if (origin.current && key.current !== origin.current.hit.key) {
      clearTimeout(showTimer.current);
      key.current = origin.current.hit.key;
    }
  }
  function scheduleHide(delay: number) {
    if (pinned || drag.current || !key.current) return;
    if (!origin.current) { stop(); return; }
    if (hideTimer.current && hideDelay.current === delay) return;
    hold();
    hideDelay.current = delay;
    hideTimer.current = setTimeout(() => {
      hideTimer.current = undefined;
      if (!box.current?.matches(":hover") && !box.current?.contains(document.activeElement)) close();
    }, delay);
  }
  const leave = () => scheduleHide(160);
  function crossGap() { stay(); scheduleHide(650); }
  function approaching(x: number, y: number) {
    const from = origin.current, rect = box.current?.getBoundingClientRect();
    if (!from || !rect) return false;
    const dx = Math.max(rect.left - x, x - rect.right, 0);
    const dy = Math.max(rect.top - y, y - rect.bottom, 0);
    const distance = Math.hypot(dx, dy);
    const above = rect.bottom <= from.y, edge = above ? rect.bottom : rect.top;
    const progress = (y - from.y) / (edge - from.y || 1);
    const within = progress > 0 && progress <= 1 &&
      x >= from.x + (rect.left - from.x) * progress - 6 &&
      x <= from.x + (rect.right - from.x) * progress + 6;
    const toward = within && distance <= lastDistance.current + 1;
    lastDistance.current = distance;
    return toward;
  }
  function hover(hit: Reference | undefined, x: number, y: number) {
    if (pinned) return;
    if (origin.current && hit?.key !== origin.current.hit.key && approaching(x,y)) {
      crossGap(); return;
    }
    if (!hit) {
      if (origin.current && key.current !== origin.current.hit.key) stay();
      leave(); return;
    }
    hold();
    if (key.current === hit.key) return;
    clearTimeout(showTimer.current);
    key.current = hit.key;
    if (origin.current?.hit.key === hit.key) return;
    showTimer.current = setTimeout(async () => {
      job.current?.abort();
      const controller = new AbortController();
      job.current = controller;
      const next = { hit, x, y };
      origin.current = next;
      lastDistance.current = Infinity;
      place(null); enlarge(false); setCard(next);
      try {
        const result = cache.current.get(hit.key) || await resolveReference(doc, hit, controller.signal, navigation);
        if (controller.signal.aborted) return;
        if (!result) { close(); return; }
        if (cache.current.size >= 24) cache.current.delete(cache.current.keys().next().value);
        cache.current.set(hit.key, result);
        setCard({ ...next, result });
      } catch { if (!controller.signal.aborted) close(); }
    }, 240);
  }
  useEffect(() => {
    cache.current.clear();
    close();
    return stop;
  }, [doc]);
  useEffect(() => { cache.current.clear(); }, [navigation]);
  async function follow(hit: Reference, x: number, y: number) {
    stop();
    const controller = new AbortController();
    job.current = controller;
    try {
      const result = cache.current.get(hit.key) || await resolveReference(doc, hit, controller.signal, navigation);
      if (result && !controller.signal.aborted) {
        if (result.entries || result.search) {
          const next = { hit, x, y, result };
          key.current = hit.key; origin.current = next; setCard(next); pin(true); place(null);
        } else { jump(result.page, result.y, !!result.overview); close(); }
      }
    } catch { /* Switching PDF or starting another gesture cancels the pending jump. */ }
  }
  useEffect(() => {
    if (!card) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const away = (e: PointerEvent) => {
      if (!pinned && !box.current?.contains(e.target as Node)) close();
    };
    const traverse = (e: PointerEvent) => {
      if (pinned || e.buttons || box.current?.contains(e.target as Node) ||
          (e.target as Element)?.closest?.(".pdf-page")) return;
      if (approaching(e.clientX, e.clientY)) crossGap();
      else leave();
    };
    const resize = () => {
      if (!pinned) close();
      else setCard((c) => c && { ...c });
    };
    window.addEventListener("pointermove", traverse);
    window.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointermove", traverse);
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("resize", resize);
    };
  }, [!!card, pinned]);
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(() =>
      setHeight(box.current?.offsetHeight || 230),
    );
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [!!card]);
  const result = card?.result;
  const title =
    t(
      {
        figure: "图",
        table: "表格",
        equation: "公式",
        citation: "参考文献条目",
        section: "章节",
        destination: "出处预览",
      }[result?.kind || card?.hit.kind || "destination"],
    ) +
    (result?.number || card?.hit.number
      ? " " + (result?.number || card?.hit.number)
      : "");
  const width = Math.min(
    window.innerWidth - 16,
    large
      ? 660
      : result?.kind === "figure" ||
          result?.kind === "table" ||
          result?.kind === "equation"
        ? 414
        : 354,
  );
  const left =
    card && inside(position?.x ?? card.x - 22, window.innerWidth - width);
  const top =
    card &&
    inside(
      position?.y ??
        (card.y + height + 18 <= window.innerHeight - 8
          ? card.y + 14
          : card.y - height - 14),
      window.innerHeight - height,
    );
  function moveTo(x: number, y: number) {
    stay();
    pin(true);
    place({
      x: inside(x, window.innerWidth - width),
      y: inside(y, window.innerHeight - height),
    });
  }
  const preview =
    card &&
    createPortal(
      <aside
        ref={box}
        role="dialog"
        aria-label={t("引用预览")}
        className="pdf-reference-preview"
        data-kind={result?.kind}
        data-pinned={pinned}
        style={{ width, top, left }}
        onPointerEnter={stay}
        onPointerLeave={leave}
        onFocus={stay}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) leave();
        }}
      >
        <header
          tabIndex={0}
          aria-label={t("移动出处预览")}
          title={t("移动出处预览")}
          onPointerDown={(event) => {
            if (
              !canStartDrag(event) ||
              (event.target as Element).closest("button")
            )
              return;
            stay();
            const rect = box.current.getBoundingClientRect();
            drag.current = {
              id: event.pointerId,
              pointer: { x: event.clientX, y: event.clientY },
              origin: { x: rect.left, y: rect.top },
              moved: false,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const d = drag.current;
            if (!d || d.id !== event.pointerId) return;
            const dx = event.clientX - d.pointer.x,
              dy = event.clientY - d.pointer.y;
            if (!d.moved && Math.hypot(dx, dy) < 3) return;
            d.moved = true;
            moveTo(d.origin.x + dx, d.origin.y + dy);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            const step: Record<string, number[]> = {
              ArrowLeft: [-16, 0],
              ArrowRight: [16, 0],
              ArrowUp: [0, -16],
              ArrowDown: [0, 16],
            };
            const delta = step[event.key];
            if (!delta) return;
            event.preventDefault();
            event.stopPropagation();
            moveTo(left + delta[0], top + delta[1]);
          }}
        >
          <strong>{title}</strong>
          {result && !result.entries && !result.search && <small>{t("第 {n} 页", { n: result.page + 1 })}</small>}
          <span className="spacer" />
          <button
            type="button"
            title={t(large ? "缩小预览" : "放大预览")}
            aria-label={t(large ? "缩小预览" : "放大预览")}
            onClick={() => enlarge(!large)}
          >
            {large ? <Minimize2 /> : <Maximize2 />}
          </button>
          <button
            type="button"
            title={t(pinned ? "取消固定预览" : "固定预览")}
            aria-label={t(pinned ? "取消固定预览" : "固定预览")}
            data-pin-control
            aria-pressed={pinned}
            onClick={() => {
              stay();
              pin(!pinned);
            }}
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
          <button
            type="button"
            title={t("关闭")}
            aria-label={t("关闭")}
            onClick={close}
          >
            <X />
          </button>
        </header>
        <div className="pdf-preview-body" aria-busy={!result}>
          {result ? (
            <>
              {result.alternatives && <p>{t("未找到对应年份，下列为同一作者的书目。")}</p>}
              {result.entries && <ol className="pdf-preview-citations">
                {result.entries.map(entry => <li key={entry.number + ":" + entry.page + ":" + entry.y}>
                  <button type="button" onClick={() => { jump(entry.page, entry.y, false); close(); }}>
                    <span>{/^\d+$/.test(entry.number) ? "[" + entry.number + "]" : entry.number}</span>
                    <span>{entry.text.replace(/^\s*(?:\[\d+\]|\d+[.)])\s*/, "")}</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                </li>)}
              </ol>}
              {!!result.missing?.length && <small>{t("未定位的引用")} · {result.missing.join(", ")}</small>}
              {result.search && !result.missing?.length && <p>{t("尚未在原文中确认此处的跳转位置。")}</p>}
              {result.image && <img src={result.image} alt={title} />}{" "}
              {result.text && <p>{result.text}</p>}
            </>
          ) : (
            <small>{t("正在读取…")}</small>
          )}
        </div>
        {result && (result.search || !result.entries) && (
          <footer>
            {cite && result.region && <button type="button" onClick={() => { cite(result); close(); }}>{t("引用到笔记")}</button>}
            <button
              type="button"
              onClick={() => {
                if (result.search) findSource?.(result.search);
                else jump(result.page, result.y, !!result.overview);
                close();
              }}
            >
              {t(result.search ? "查找原文" : "跳到出处")}
              <ArrowUpRight />
            </button>
          </footer>
        )}
      </aside>,
      document.body,
    );
  return {
    hover,
    follow,
    leave,
    dismiss: () => {
      if (!pinned) close();
    },
    preview,
  };
}
