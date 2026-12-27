import { t } from "./locale";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Highlighter,
  MessageSquare,
  Minus,
  Plus,
  Quote,
  StickyNote,
} from "lucide-react";
import * as pdfjs from "pdfjs-dist";
import { acquireSourceFile, pdfFrame, publishPdfFrame } from "./pdfDocument";
import "./reader.css";
import { api, Button, Empty, ErrorLine, Field, Modal, Row } from "./shared";
export function Reader({ asset, focus, act, onAnchor, ask, refresh }: any) {
  const [doc, setDoc] = useState<any>(null),
    [page, setPage] = useState(
      focus?.pdf_page_index ??
        Number(localStorage.getItem("atlas-page-" + asset.id) || 0),
    ),
    [zoom, setZoom] = useState(1);
  const [picked, pick] = useState<any>(null),
    [error, fail] = useState(""),
    [note, setNote] = useState(false),
    [body, setBody] = useState(""),
    [title, setTitle] = useState(""),
    [width, setWidth] = useState(560);
  const canvas = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null),
    shell = useRef<HTMLDivElement>(null),
    wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    setDoc(null);
    fail("");
    pick(null);
    setPage(
      focus?.pdf_page_index ??
        Number(localStorage.getItem("atlas-page-" + asset.id) || 0),
    );
    const { file, release } = acquireSourceFile("/api/v1/assets/" + asset.id + "/file");
    file.promise
      .then((d) => {
        if (alive) setDoc(d);
      })
      .catch((e) => alive && fail(e.message));
    return () => {
      alive = false;
      release();
    };
  }, [asset.id]);
  useEffect(() => {
    if (focus?.pdf_page_index != null) setPage(focus.pdf_page_index);
  }, [focus]);
  useEffect(() => {
    if (!wrap.current) return;
    const ob = new ResizeObserver(([e]) =>
      setWidth(Math.max(250, e.contentRect.width - 26)),
    );
    ob.observe(wrap.current);
    return () => ob.disconnect();
  }, []);
  useEffect(() => {
    if (!doc) return;
    let alive = true, render: pdfjs.RenderTask;
    (async () => {
      const p = await doc.getPage(page + 1);
      if (!alive) return;
      const v = p.getViewport({ scale: 1 }),
        scale = Math.min(1.8, width / v.width) * zoom,
        view = p.getViewport({ scale });
      const cv = canvas.current,
        el = layer.current;
      if (!cv || !el) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const frame = pdfFrame(Math.floor(view.width * ratio), Math.floor(view.height * ratio));
      cv.style.width = view.width + "px";
      cv.style.height = view.height + "px";
      shell.current.style.width = view.width + "px";
      shell.current.style.height = view.height + "px";
      shell.current.style.setProperty("--scale-factor", String(scale));
      shell.current.style.setProperty("--total-scale-factor", String(scale));
      el.replaceChildren();
      render = p.render({
        canvas: frame,
        viewport: view,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      });
      await Promise.all([
        render.promise.then(() => {
          if (alive) publishPdfFrame(cv, frame);
        }).finally(() => {
          if (frame.width) frame.width = frame.height = 0;
        }),
        p.getTextContent().then(async (content) => {
          if (!alive) return;
          const next = el.cloneNode(false) as HTMLDivElement;
          await new pdfjs.TextLayer({
            textContentSource: content,
            container: next,
            viewport: view,
          }).render();
          if (!alive) return;
          el.style.cssText = next.style.cssText;
          el.dataset.mainRotation = next.dataset.mainRotation || "0";
          el.replaceChildren(...Array.from(next.childNodes));
        }),
      ]);
    })().catch((e) => {
      if (alive && e.name !== "RenderingCancelledException") fail(e.message);
    });
    return () => {
      alive = false;
      render?.cancel();
    };
  }, [doc, page, width, zoom]);
  useEffect(() => {
    if (doc) localStorage.setItem("atlas-page-" + asset.id, String(page));
  }, [asset.id, page, doc]);
  function capture() {
    const sel = window.getSelection();
    if (
      !sel?.rangeCount ||
      !sel.toString().trim() ||
      !layer.current?.contains(sel.anchorNode)
    )
      return;
    const r = sel.getRangeAt(0),
      b = shell.current.getBoundingClientRect(),
      clamp = (x: number) => Math.max(0, Math.min(1, x));
    const rects = [...r.getClientRects()]
      .filter((x) => x.width && x.height)
      .map((x) => [
        clamp((x.left - b.left) / b.width),
        clamp((x.top - b.top) / b.height),
        clamp((x.right - b.left) / b.width),
        clamp((x.bottom - b.top) / b.height),
      ]);
    pick({
      asset_id: asset.id,
      pdf_page_index: page,
      quote: sel.toString(),
      rects,
      extractor: "PDF.js " + pdfjs.version,
      rotation: "display-normalized",
    });
  }
  async function save() {
    const labels = await doc.getPageLabels();
    const a = await api("anchors", "POST", {
      ...picked,
      printed_page_label: labels?.[page] || null,
    });
    onAnchor(a);
    return a;
  }
  return (
    <div className="reader">
      <div className="reader-tools">
        <b title={asset.filename}>{asset.filename}</b>
        <span className="spacer" />
        <button
          aria-label={t("上一页")}
          disabled={page === 0}
          onClick={() => {
            setPage(page - 1);
            pick(null);
          }}
        >
          <ChevronLeft size={16} />
        </button>
        <span>
          {page + 1} / {doc?.numPages || "…"}
        </span>
        <button
          aria-label={t("下一页")}
          disabled={!doc || page + 1 >= doc.numPages}
          onClick={() => {
            setPage(page + 1);
            pick(null);
          }}
        >
          <ChevronRight size={16} />
        </button>
        <button
          aria-label={t("缩小")}
          onClick={() => setZoom(Math.max(0.6, zoom - 0.15))}
        >
          <Minus size={15} />
        </button>
        <button
          aria-label={t("放大")}
          onClick={() => setZoom(Math.min(2, zoom + 0.15))}
        >
          <Plus size={15} />
        </button>
      </div>
      <ErrorLine text={error} />
      <div className="pdf-scroll" ref={wrap}>
        <div
          className="pdf-page"
          ref={shell}
          onMouseUp={capture}
          onTouchEnd={capture}
        >
          <canvas ref={canvas} />
          <div ref={layer} className="textLayer" />
          {(focus?.pdf_page_index === page ? focus.rects || [] : []).map(
            (r: any, i: number) => (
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
            ),
          )}
        </div>
      </div>
      {picked && (
        <div className="selection">
          <Quote size={16} />
          <span>{picked.quote.slice(0, 100)}</span>
          <Button
            onClick={() =>
              act(async () => {
                const a = await save();
                await api("annotations", "POST", { anchor_id: a.id, body: "" });
                refresh();
              })
            }
          >
            <Highlighter size={14} />
            {t("高亮")}
          </Button>
          <Button
            onClick={() => {
              setNote(true);
              setTitle(picked.quote.slice(0, 32));
            }}
          >
            <StickyNote size={14} />
            {t("笔记")}
          </Button>
          <Button
            onClick={() =>
              act(async () => {
                const a = await save();
                ask(picked.quote, [a.id]);
              })
            }
          >
            <MessageSquare size={14} />
            {t("问助手")}
          </Button>
        </div>
      )}
      {note && (
        <Modal title={t("带来源的笔记")} close={() => setNote(false)}>
          <Field name={t("标题")}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <blockquote>{picked.quote}</blockquote>
          <Field name={t("我的笔记")}>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          <Button
            primary
            onClick={() =>
              act(async () => {
                const a = await save();
                await api("notes", "POST", {
                  title,
                  body,
                  anchor_ids: [a.id],
                  targets: [a.data.work_id],
                });
                setNote(false);
                refresh();
              })
            }
          >
            {t("保存笔记")}
          </Button>
        </Modal>
      )}
    </div>
  );
}
