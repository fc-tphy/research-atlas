import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Highlighter,
  ListTree,
  MessageSquare,
  PenLine,
  SquareDashed,
  Trash2,
  Type,
  Underline,
  X,
} from "lucide-react";
import { t } from "./locale";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";

export const pens = {
  highlight: { label: "高亮笔", icon: Highlighter },
  underline: { label: "下划线笔", icon: Underline },
  note: { label: "便签批注", icon: MessageSquare },
  text: { label: "文本批注", icon: Type },
  area: { label: "区域批注", icon: SquareDashed },
  ink: { label: "手绘笔", icon: PenLine },
} as const;
export type Pen = keyof typeof pens;
export type PdfTool = Pen | "select" | "capture" | "eraser";
export type PdfMark = {
  id: string;
  rev: number;
  asset_id: string;
  style: Pen;
  color: string;
  pdf_page_index: number;
  rects: number[][];
  coordinates: string;
  points: number[][];
  quote: string;
  body: string;
  printed_page_label?: string;
};
export const penColors = [
  ["黄色", "#ecc64b"],
  ["橙色", "#e89345"],
  ["红色", "#e46a69"],
  ["粉色", "#e483aa"],
  ["紫色", "#a58be1"],
  ["蓝色", "#609fea"],
  ["青色", "#4cb8bd"],
  ["绿色", "#74b982"],
];
export function Palette({
  color,
  choose,
}: {
  color: string;
  choose: (v: string) => void;
}) {
  return (
    <div className="pdf-palette" role="group" aria-label={t("批注颜色")}>
      {penColors.map(([label, hex]) => (
        <button
          type="button"
          key={hex}
          title={t(label)}
          aria-label={t(label)}
          aria-pressed={hex === color}
          style={{ "--swatch": hex } as React.CSSProperties}
          onClick={() => choose(hex)}
        >
          {color === hex && <Check size={13} />}
        </button>
      ))}
      <label className="pdf-custom-color" title={t("自选颜色")}>
        <input
          type="color"
          aria-label={t("自选颜色")}
          value={color}
          onChange={(e) => choose(e.target.value)}
        />
      </label>
    </div>
  );
}

export type OutlineItem = {
  title: string;
  dest?: any;
  items?: OutlineItem[];
  page?: number;
  fraction?: number;
};
type Location = { page: number; fraction: number };
const locations = new WeakMap<
  PDFDocumentProxy,
  Map<string, Promise<Location | null>>
>();
export function documentLocation(
  doc: PDFDocumentProxy,
  item: OutlineItem,
  rotation = 0,
): Promise<Location | null> {
  if (item.page != null)
    return Promise.resolve({ page: item.page, fraction: item.fraction || 0 });
  if (!item.dest) return Promise.resolve(null);
  let cache = locations.get(doc);
  if (!cache) locations.set(doc, (cache = new Map()));
  const key = rotation + ":" + JSON.stringify(item.dest);
  if (!cache.has(key))
    cache.set(
      key,
      (async () => {
        const dest =
          typeof item.dest === "string"
            ? await doc.getDestination(item.dest)
            : item.dest;
        if (!Array.isArray(dest)) return null;
        const n =
          typeof dest[0] === "number"
            ? dest[0]
            : await doc.getPageIndex(dest[0]);
        const mode = dest[1]?.name,
          x = mode === "XYZ" || mode === "FitR" ? dest[2] : null;
        const y =
          mode === "XYZ"
            ? dest[3]
            : mode === "FitR"
              ? dest[5]
              : ["FitH", "FitBH"].includes(mode)
                ? dest[2]
                : null;
        if (y == null) return { page: n, fraction: 0 };
        const page = await doc.getPage(n + 1),
          v = page.getViewport({
            scale: 1,
            rotation: (page.rotate + rotation) % 360,
          });
        return {
          page: n,
          fraction: Math.max(
            0,
            Math.min(
              1,
              v.convertToViewportPoint(x ?? v.viewBox[0], y)[1] / v.height,
            ),
          ),
        };
      })().catch(() => {
        cache.delete(key);
        return null;
      }),
    );
  return cache.get(key)!;
}
async function textOutline(doc: PDFDocumentProxy, signal: AbortSignal) {
  const root: OutlineItem[] = [],
    stack: { depth: number; item: OutlineItem }[] = [];
  for (let n = 0; n < doc.numPages; n++) {
    signal.throwIfAborted();
    const page = await doc.getPage(n + 1),
      viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const rows: {
      title: string;
      y: number;
      x: number;
      end: number;
      h: number;
    }[] = [];
    for (const part of content.items) {
      if (!("str" in part) || !part.str.trim()) continue;
      const [x, y] = viewport.convertToViewportPoint(
        part.transform[4],
        part.transform[5],
      );
      const h = Math.hypot(part.transform[2], part.transform[3]),
        prev = rows.at(-1);
      if (
        prev &&
        Math.abs(prev.y - y) < 2 &&
        x >= prev.end - 2 &&
        x - prev.end < h * 2
      ) {
        prev.title += " " + part.str.trim();
        prev.end = x + part.width;
      } else
        rows.push({ title: part.str.trim(), x, end: x + part.width, y, h });
    }
    const sizes = rows.map((r) => r.h).sort((a, b) => a - b),
      median = sizes[Math.floor(sizes.length / 2)] || 0;
    for (const row of rows) {
      const title = row.title.trim();
      if (title.length > 100 || row.h < median * 0.95 || /[。;!?]$/.test(title))
        continue;
      const numbered = title.match(/^(\d+(?:\.\d+){0,4})[.、]?\s+\p{L}/u);
      const named =
        /^(abstract|introduction|conclusions?|references|bibliography|acknowledg[e]?ments?|appendix(?:\s+[a-z])?|摘要|引言|结论|参考文献|致谢)$/i.test(
          title,
        );
      const roman = /^[IVXLCDM]+\.\s+\p{L}/u.test(title);
      const chinese = /^第[一二三四五六七八九十百\d]+[章节篇]\s*\S/.test(title);
      if (!named && !roman && !chinese && !numbered) continue;
      if (!named && !chinese && /[.;:]$/.test(title)) continue;
      const depth = numbered ? numbered[1].split(".").length : 1;
      const item: OutlineItem = {
        title,
        page: n,
        fraction: Math.max(0, (row.y - row.h) / viewport.height),
        items: [],
      };
      while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
      (stack.at(-1)?.item.items || root).push(item);
      stack.push({ depth, item });
    }
  }
  return root;
}

export function PdfNavigator({
  open,
  doc,
  outline,
  page,
  fraction,
  rotation,
  section,
  setSection,
  close,
  navigate,
  marks,
  openMark,
  removeMark,
}: {
  open: boolean;
  doc: PDFDocumentProxy;
  outline: OutlineItem[] | null;
  page: number;
  fraction: number;
  rotation: number;
  section: string;
  setSection: (s: string) => void;
  close: () => void;
  navigate: (o: OutlineItem) => void;
  marks: PdfMark[];
  openMark: (m: PdfMark) => void;
  removeMark?: (m: PdfMark) => void;
}) {
  const [expanded, expand] = useState<Set<string>>(() => new Set());
  const [inferred, infer] = useState<OutlineItem[] | null>(null);
  const items = outline?.length ? outline : inferred;
  const [headings, setHeadings] = useState<(Location & { id: string })[]>([]);
  useEffect(() => {
    if (!doc || !items || !open) return;
    let live = true;
    const targets: (Location & { id: string })[] = [];
    async function visit(entries: OutlineItem[], parent: string) {
      for (const [i, item] of entries.entries()) {
        if (!live) return;
        const id = parent + "/" + i,
          loc = await documentLocation(doc, item, rotation);
        if (loc) targets.push({ ...loc, id });
        if (item.items) await visit(item.items, id);
      }
    }
    visit(items, "").then(() => {
      if (live)
        setHeadings(
          targets.sort((a, b) => a.page - b.page || a.fraction - b.fraction),
        );
    });
    return () => {
      live = false;
    };
  }, [doc, items, open, rotation]);
  const active = headings
    .filter(
      (h) =>
        h.page < page || (h.page === page && h.fraction <= fraction + 0.04),
    )
    .at(-1)?.id;
  useEffect(() => {
    if (
      !open ||
      !doc ||
      outline?.length !== 0 ||
      section !== "outline" ||
      inferred !== null
    )
      return;
    const controller = new AbortController();
    textOutline(doc, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) infer(items);
      })
      .catch(() => {
        if (!controller.signal.aborted) infer([]);
      });
    return () => controller.abort();
  }, [open, doc, outline, section, inferred]);
  function toggle(id: string) {
    expand((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function tree(items: OutlineItem[], path = "", depth = 0): React.ReactNode {
    return items.map((o, i) => {
      const id = path + "/" + i,
        branch = !!o.items?.length,
        open = expanded.has(id);
      return (
        <li key={id}>
          <div
            className="pdf-outline-row"
            data-active={active === id}
            style={{ paddingInlineStart: 6 + depth * 12 }}
          >
            {branch ? (
              <button
                type="button"
                className="pdf-disclosure"
                aria-expanded={open}
                aria-label={t(open ? "收起 {name}" : "展开 {name}", {
                  name: o.title,
                })}
                onClick={() => toggle(id)}
              >
                {open ? <ChevronDown /> : <ChevronRight />}
              </button>
            ) : (
              <span className="pdf-leaf" />
            )}
            <button
              type="button"
              title={o.title}
              aria-current={active === id ? "location" : undefined}
              className="pdf-heading-link"
              onClick={() => {
                if (o.dest || o.page != null) navigate(o);
                else if (branch) toggle(id);
              }}
            >
              <span>{o.title}</span>
            </button>
          </div>
          {branch && open && <ul>{tree(o.items!, id, depth + 1)}</ul>}
        </li>
      );
    });
  }
  return (
    <aside className="pdf-navigator" hidden={!open} aria-label={t("文档导航")}>
      <header>
        {(
          [
            ["outline", "章节大纲", ListTree],
            ["annotations", "文内批注", FileText],
          ] as const
        ).filter(([key]) => key !== "annotations" || removeMark).map(([key, label, Icon]) => (
          <button
            type="button"
            key={key}
            aria-pressed={section === key}
            onClick={() => setSection(key)}
          >
            <Icon />
            {t(label)}
          </button>
        ))}
        <button
          type="button"
          className="pdf-nav-close"
          aria-label={t("关闭")}
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="pdf-nav-content">
        {section === "outline" ? (
          items?.length ? (
            <nav aria-label={t("文章目录")}>
              <ul>{tree(items)}</ul>
            </nav>
          ) : (
            <p>{t(items ? "未找到章节标题" : "正在读取…")}</p>
          )
        ) : marks.length ? (
          marks.map((m) => {
            const Icon = (pens[m.style] || pens.highlight).icon;
            return (
              <div className="pdf-mark-entry" key={m.id}>
                <button type="button" onClick={() => openMark(m)}>
                  <Icon style={{ color: m.color.slice(0, 7) }} />
                  <span>
                    {m.body || m.quote || t(pens[m.style]?.label || "高亮笔")}
                    <small>
                      {t("第 {n} 页", {
                        n: m.printed_page_label || m.pdf_page_index + 1,
                      })}
                    </small>
                  </span>
                </button>
                <button
                  type="button"
                  title={t("删除批注")}
                  aria-label={t("删除批注")}
                  onClick={() => removeMark(m)}
                >
                  <Trash2 />
                </button>
              </div>
            );
          })
        ) : (
          <p>{t("此 PDF 暂无批注")}</p>
        )}
      </div>
    </aside>
  );
}
