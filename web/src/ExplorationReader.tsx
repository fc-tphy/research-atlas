import { FileImage } from "./FileImage";
import { useReaderPosition } from "./readerPosition";
import React, { useState, useEffect, useRef } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Image as ImageIcon,
  Plus,
  Minus,
  Highlighter,
  NotebookPen,
  ChevronRight,
  ChevronLeft,
} from "lucide-react";
import { api, Row } from "./shared";
import { Icon, tr, fileURL } from "./ExplorationCommon";
import { Preview } from "./ExplorationNote";
import { FileTitle } from "./FilePdf";
import { PaneClose } from "./WorkspacePanes";
import { FilePreview } from "./FilePreview";
import { PdfSource } from "./ArticleReader";

export function info(s: Row) {
  return [
    s.authors?.join(", "),
    s.year,
    s.edition,
    s.label,
    s.doi,
    s.isbn,
    s.url,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function ExplorerReader({
  base,
  src,
  close,
  storage,
  focus,
  excerpt,
  noteMenu,
  ask,
  act,
  context,
  active = true,
  link,
}: any) {
  const key = storage + ":position:" + src.id + ":" + src.version;
  const { getPos, setPos: update } = useReaderPosition(key);
  const pos = getPos();
  const [part, T] = useState<Row | null>(null),
    [err, E] = useState(""),
    [pick, S] = useState<Row | null>(null),
    [marks, L] = useState([]),
    [q, Q] = useState(""),
    [hit, H] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const section = pos.page || 0,
    url = fileURL(base, src),
    pdf = src.format === "pdf";
  const marksUrl = base + "/sources/" + src.id + "/marks";
  function refresh() {
    api(marksUrl)
      .then(L)
      .catch((e) => E(e.message));
  }
  useEffect(() => {
    if (active)
      context({ source: src.id, section, selection: pick?.quote || "" });
  }, [src.id, section, pick, active]);
  useEffect(() => {
    if (!pdf && focus?.section != null)
      update({ page: focus.section, scroll: 0 });
  }, [focus]);
  useEffect(() => {
    if (
      ["image", "metadata", "pdf", "unavailable", "file"].includes(src.format)
    )
      return;
    let live = true;
    E("");
    T(null);
    S(null);
    H(0);
    api(base + "/sources/" + src.id + "/section?index=" + section)
      .then((r) => {
        if (live) T(r);
      })
      .catch((e) => live && E(e.message));
    refresh();
    return () => {
      live = false;
    };
  }, [section, src.id]);
  useEffect(() => {
    if (!part || !ref.current) return;
    ref.current.scrollTop = pos.scroll || 0;
    if (focus?.offset >= 0 && focus.section === section) {
      const target = ref.current.querySelector(
        "[data-offset='" + focus.offset + "']",
      );
      if (!target)
        E(
          tr(
            "The original passage could not be located exactly.",
            "无法准确定位原段落。",
          ),
        );
      target?.scrollIntoView({ block: "center" });
    }
  }, [part, focus]);
  function selectText() {
    const sel = window.getSelection();
    if (
      !sel?.rangeCount ||
      sel.isCollapsed ||
      !ref.current?.contains(sel.anchorNode)
    )
      return;
    let quote = sel.toString();
    const range = sel.getRangeAt(0).cloneRange();
    range.selectNodeContents(ref.current);
    range.setEnd(
      sel.getRangeAt(0).startContainer,
      sel.getRangeAt(0).startOffset,
    );
    let offset = range.toString().length;
    if (!part.text.startsWith(quote, offset)) {
      const index = part.text.indexOf(quote);
      offset =
        index >= 0 && index === part.text.lastIndexOf(quote) ? index : -1;
    }
    S({ quote, offset, section });
  }
  function discuss(a) {
    if (a?.quote) ask(a.quote);
    else
      ask(
        tr("Explain the selected area on page ", "请解释所选区域，页码 ") +
          ((a?.pdf_page_index ?? section) + 1),
      );
  }
  const title = (
    <>
      {src.format === "image" ? <ImageIcon size={14}><title>{src.title}</title></ImageIcon> : <BookOpen size={14}><title>{src.title}</title></BookOpen>}
      <span translate="no" title={src.title}>{src.title}</span>
    </>
  );
  if (["file", "unavailable"].includes(src.format)) {
    return <FilePreview bar={{title, close, actions: noteMenu}} name={src.filename || src.title} version={src.version}
      target={{kind: "exploration", id: src.project || base.split("/").pop(), source: src.id}}
      download={url} />;
  }
  if (src.format === "metadata")
    return (
      <div className="ex-empty">
        {noteMenu}
        <PaneClose close={close} corner />
        <BookOpen />
        <h2>{src.title}</h2>
        <p>{info(src)}</p>
        <p>{tr("Bibliography only. No readable original is attached.", "仅有书目信息，暂无可读原件。")}</p>
      </div>
    );
  const hits: number[] = [];
  if (q && part) {
    const t = part.text.toLowerCase();
    for (
      let k = t.indexOf(q.toLowerCase());
      k >= 0 && hits.length < 500;
      k = t.indexOf(q.toLowerCase(), k + q.length)
    )
      hits.push(k);
  }
  function body() {
    const ranges = [
      ...marks.filter((m) => m.section === section),
      ...(focus?.section === section ? [focus] : []),
      ...hits.map((offset, i) => ({ offset, quote: q, hit: i })),
    ]
      .filter((m) => m.offset >= 0 && m.quote)
      .sort((a, b) => a.offset - b.offset);
    if (!ranges.length && src.format === "markdown")
      return <Preview text={part.text} base={base} onLink={link} />;
    let cur = 0;
    const chunks = [];
    for (const r of ranges) {
      if (
        r.offset < cur ||
        (!("hit" in r) && !part.text.startsWith(r.quote, r.offset))
      )
        continue;
      chunks.push(part.text.slice(cur, r.offset));
      cur = r.offset + r.quote.length;
      chunks.push(
        <mark
          data-offset={r.offset}
          data-hit={r.hit}
          className={r.hit === hit ? "found" : ""}
          key={r.offset}
          title={r.body}
          onClick={() =>
            window.getSelection()?.isCollapsed &&
            r.id &&
            act(async () => {
              await api(base + "/edit", "POST", {
                op: "mark",
                source: src.id,
                erase: [r],
              });
              refresh();
            })
          }
        >
          {part.text.slice(r.offset, cur)}
        </mark>,
      );
    }
    return (
      <article>
        {chunks}
        {part.text.slice(cur)}
      </article>
    );
  }
  return (
    <div className="ex-reader">
      {pdf ? (
        <div className="article-reader project-pdf">
          <PdfSource
            bar={{ title, actions: noteMenu }}
            closePane={close}
            tab={{ asset: src.id, filename: src.filename || src.title }}
            sourceUrl={url}
            overlay={base}
            getPos={getPos}
            setPos={update}
            onPick={S}
            selection={pick}
            focus={focus?.pdf_page_index != null ? focus : null}
            act={act}
            refresh={() => {}}
            evidenceActions={[]}
            insertExcerpt={excerpt}
            askSelection={discuss}
            savePdf={() => {
              const a = document.createElement("a");
              a.href = url;
              a.download = src.filename;
              a.click();
            }}
          />
        </div>
      ) : src.format === "image" ? (
        <FileImage key={src.id} name={src.title} url={url} bar={{ title, close, actions: noteMenu }}
          onError={() => E(tr("Image unavailable", "无法加载图片"))} />
      ) : (
        <>
          <div className="ex-line ex-readerbar" data-pane-drag>
            <FileTitle title={title} />
            {noteMenu}
            <span className="ex-spacer" />
            {part && <>
              <Icon
                title={tr("Previous", "上一节")}
                disabled={!section}
                onClick={() => update({ page: section - 1, scroll: 0 })}
              >
                <ChevronLeft />
              </Icon>
              <select
                value={section}
                onChange={(e) => update({ page: +e.target.value, scroll: 0 })}
              >
                {part.outline.map((o, i) => (
                  <option key={i} value={i}>
                    {i + 1} · {o || src.title}
                  </option>
                ))}
              </select>
              <Icon
                title={tr("Next", "下一节")}
                disabled={section + 1 >= part.outline.length}
                onClick={() => update({ page: section + 1, scroll: 0 })}
              >
                <ChevronRight />
              </Icon>
              <input
                type="search"
                value={q}
                aria-label={tr("Find in section", "节内搜索")}
                title={tr("Find in section", "节内搜索")}
                placeholder={tr("Find", "查找")}
                onChange={(e) => {
                  Q(e.target.value);
                  H(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hits.length) {
                    const i = (hit + 1) % hits.length;
                    H(i);
                    ref.current
                      ?.querySelector("[data-hit='" + i + "']")
                      ?.scrollIntoView({ block: "center" });
                  }
                }}
              />
              {q && <small>{hits.length}</small>}
              <Icon
                title={tr("Zoom out", "缩小")}
                onClick={() =>
                  update({ size: Math.max(12, (pos.size || 17) - 1) })
                }
              >
                <Minus />
              </Icon>
              <Icon
                title={tr("Zoom in", "放大")}
                onClick={() =>
                  update({ size: Math.min(32, (pos.size || 17) + 1) })
                }
              >
                <Plus />
              </Icon>
            </>}
            <PaneClose close={close} />
          </div>
          {part && (
            <div
              className="ex-reading"
              style={{ fontSize: (pos.size || 17) + "px" }}
              ref={ref}
              onMouseUp={selectText}
              onScroll={(e) => update({ scroll: e.currentTarget.scrollTop })}
            >
              {body()}
            </div>
          )}
        </>
      )}
      {err && <div role="alert">{err}</div>}
      {pick && (
        <div
          className="ex-line ex-clip"
          onMouseDown={(e) => e.preventDefault()}
        >
          {!pdf && pick.offset >= 0 && (
            <Icon
              title={tr("Highlight", "高亮")}
              onClick={() =>
                act(async () => {
                  await api(base + "/edit", "POST", {
                    op: "mark",
                    source: src.id,
                    anchor: pick,
                  });
                  refresh();
                  S(null);
                })
              }
            >
              <Highlighter />
            </Icon>
          )}
          <button
            onClick={(event) => {
              const selection = window.getSelection();
              if (
                event.currentTarget
                  .closest(".ex-reader")
                  ?.contains(selection?.anchorNode)
              )
                selection?.removeAllRanges();
              excerpt(pick);
              S(null);
            }}
          >
            <NotebookPen size={15} />
            {tr("Quote in note", "引用到笔记")}
          </button>
          <button onClick={() => discuss(pick)}>
            {tr("Ask AI", "问 AI")}
            <ArrowUpRight size={14} />
          </button>
          <button onClick={() => S(null)}>×</button>
        </div>
      )}
    </div>
  );
}
