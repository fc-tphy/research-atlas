import { canStartDrag } from "./primaryDrag";
import { WorkTitle } from "./ChatText";
import React, { useLayoutEffect, useRef, useState } from "react";
import {
  Paperclip,
  Link2,
  Clock3,
  LoaderCircle,
  TriangleAlert,
  Minus,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { currentLanguage, t } from "./locale";
import { Field, Row } from "./shared";
import { contentLanguage, remember, stored, useDesk } from "./workspaceUI";
import {
  defaultColumns,
  sizes,
  fitColumns,
  columnRange,
  resizeColumn,
} from "./catalogColumnLayout";
const columns = {
  title: "题名",
  author: "作者",
  year: "年份",
  format: "文件",
  journal: "刊物",
  analysis: "整理状态",
};
export function useColumns(view: string, legacy?: string[]) {
  const desk = useDesk(),
    key = desk.key + ":columns:" + view;
  const [, U] = useState(0);
  const saved = stored<any>(key, {}),
    order = Array.from(
      new Set([...(saved.order || []), ...Object.keys(columns)]),
    ) as string[];
  const pref = {
    ...saved,
    order: order.filter((c) => Object.hasOwn(columns, c)),
    visible: saved.visible || [
      ...new Set([
        ...defaultColumns,
        "format",
        ...(legacy || []).filter((c) => c !== "analysis"),
      ]),
    ],
    width: saved.width || {},
    descending: saved.descending || false,
  };
  function change(p: any) {
    remember(key, { ...stored(key, {}), ...p });
    U((v) => v + 1);
  }
  const [header, bindHeader] = useState<HTMLDivElement | null>(null);
  const [space, setSpace] = useState({ budget: 784, unit: 1 });
  useLayoutEffect(() => {
    if (!header) return;
    const measure = () => {
      if (!header.clientWidth) return;
      const style = getComputedStyle(header);
      const unit =
        parseFloat(getComputedStyle(header.parentElement!).fontSize) / 14;
      const content =
        header.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const budget = Math.max(1, Math.floor(content / unit));
      setSpace((old) =>
        old.budget === budget && old.unit === unit ? old : { budget, unit },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    measure();
    return () => observer.disconnect();
  }, [header, desk.settings.scale]);
  const shown = pref.order.filter(
    (c) => c === "title" || pref.visible.includes(c),
  );
  const layout = fitColumns(shown, pref.width, space.budget);
  function setWidth(c: string, value: number) {
    change({ width: { ...pref.width, ...resizeColumn(layout, c, value) } });
  }
  return { pref, change, layout, bindHeader, unit: space.unit, setWidth };
}
function shortAuthors(w: Row) {
  const a = w.author_labels?.length ? w.author_labels : w.authors || [];
  if (a.length <= 2) return a.join(" & ");
  return a[0] + (currentLanguage() === "zh" ? " 等" : " et al.");
}
export function fileState(w: Row) {
  const n = (w.assets || []).filter((a) => a.readable !== false).length;
  if (n)
    return {
      icon: Paperclip,
      label: n > 1 ? t("{n} 个本地文件", { n }) : t("本地文件可用"),
      n,
    };
  const status = w.download_status;
  if (status === "queued") return { icon: Clock3, label: t("已加入下载队列") };
  if (status === "running")
    return { icon: LoaderCircle, label: t("正在获取全文") };
  const labels = {
    needs_review: "全文待核对",
    ambiguous: "全文待核对",
    not_found: "未找到全文",
    unavailable: "全文暂不可获取",
    rejected: "全文来源已拒绝",
    failed: "全文获取失败",
    cancelled: "全文下载已取消",
  };
  if (labels[status]) return { icon: TriangleAlert, label: t(labels[status]) };
  return w.remote
    ? { icon: Link2, label: t("仅远程链接") }
    : { icon: Minus, label: t("暂无本地文件") };
}
export function CatalogTable({
  rows,
  manageAttachments,
  select,
  sort,
  sortBy,
  columnSettings,
  density,
  empty,
  loading,
  stale,
  sortStatus,
}: any) {
  const { pref, layout, bindHeader, unit, setWidth } =
    columnSettings as ReturnType<typeof useColumns>;
  const { cols, stacked } = layout;
  const gesture = useRef<{
    id: number;
    column: string;
    x: number;
    width: number;
    unit: number;
  } | null>(null);
  const [preview, setPreview] = useState<{
    column: string;
    width: number;
  } | null>(null);
  const widths =
    preview && cols.includes(preview.column)
      ? resizeColumn(layout, preview.column, preview.width)
      : layout.widths;
  const last = cols.at(-1);
  const template = cols.map((c) => "minmax(0, " + widths[c] + "fr)").join(" ");

  function resizeFrom(e: React.PointerEvent<HTMLSpanElement>, c: string) {
    if (!canStartDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    gesture.current = {
      id: e.pointerId,
      column: c,
      x: e.clientX,
      width: layout.widths[c],
      unit,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function cancelResize(e: React.PointerEvent<HTMLSpanElement>) {
    if (gesture.current?.id !== e.pointerId) return;
    gesture.current = null;
    setPreview(null);
  }
  function updateResize(
    e: React.PointerEvent<HTMLSpanElement>,
    commit: boolean,
  ) {
    const start = gesture.current;
    if (!start || start.id !== e.pointerId) return;
    const width = start.width + (e.clientX - start.x) / start.unit;
    if (commit) {
      if (e.clientX !== start.x && cols.includes(start.column))
        setWidth(start.column, width);
      cancelResize(e);
    } else {
      setPreview({ column: start.column, width });
    }
  }
  return (
    <div
      className={
        "work-table atlas-grid density-" + density + (stacked ? " stacked" : "")
      }
      style={
        {
          "--item-columns": template,
        } as any
      }
      {...select.listProps}
      aria-busy={loading || stale}
      role="grid"
      aria-label={t("馆藏条目")}
    >
      <div ref={bindHeader} role="row" className="grid-head">
        {cols.map((c) => (
          <div
            key={c}
            role="columnheader"
            aria-sort={
              sort === c
                ? pref.descending
                  ? "descending"
                  : "ascending"
                : "none"
            }
          >
            <button onClick={() => sortBy(c)} title={t(columns[c])}>
              {t(columns[c])}
              {sort === c &&
                (pref.descending ? (
                  <ArrowDown size={11} />
                ) : (
                  <ArrowUp size={11} />
                ))}
            </button>
            {c !== last && (
              <span
                className="column-resizer"
                role="separator"
                tabIndex={0}
                aria-label={t("列宽") + " · " + t(columns[c])}
                aria-orientation="vertical"
                aria-valuenow={widths[c]}
                aria-valuemin={sizes[c][0]}
                aria-valuemax={columnRange(layout, c).max}
                onPointerDown={(e) => resizeFrom(e, c)}
                onPointerMove={(e) => updateResize(e, false)}
                onPointerUp={(e) => updateResize(e, true)}
                onPointerCancel={cancelResize}
                onLostPointerCapture={cancelResize}
                onKeyDown={(e) => {
                  if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
                    e.preventDefault();
                    setWidth(c, widths[c] + (e.key === "ArrowRight" ? 8 : -8));
                  }
                }}
              />
            )}
          </div>
        ))}
      </div>
      {rows.map((w) => {
        const f = fileState(w),
          Icon = f.icon;
        return (
          <div
            key={w.id}
            {...select.props(w, "row")}
            className="catalog-row"
            inert={stale || undefined}
            draggable={!stale}
            data-work={w.id}
            aria-label={w.title}
          >
            {cols.map((c) => (
              <div key={c} role="gridcell" className={"cell-" + c}>
                {c === "title" ? (
                  <>
                    <span
                      className="work-title"
                      lang={contentLanguage(w.title)}
                    >
                      {w.manual_filing && (
                        <span className="manual-filing">{t("手动归档")}</span>
                      )}
                      <WorkTitle text={w.title} />
                    </span>
                    {stacked && (
                      <small title={w.authors?.join(" · ")}>
                        {shortAuthors(w) || "—"}
                      </small>
                    )}
                  </>
                ) : c === "author" ? (
                  <span title={w.authors?.join(" · ")}>
                    {shortAuthors(w) || "—"}
                  </span>
                ) : c === "format" ? (
                  <button
                    type="button"
                    className="file-state"
                    onContextMenu={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      select.showMenu(w, e.currentTarget, e.clientX, e.clientY);
                    }}
                    onKeyDown={e => {
                      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                        e.preventDefault();
                        e.stopPropagation();
                        select.showMenu(w, e.currentTarget);
                      }
                    }}
                    title={t("管理附件") + " · " + f.label}
                    aria-label={[t("管理附件"), w.title, f.label].join(" · ")}
                    onClick={e => {
                      e.stopPropagation();
                      if (e.detail < 2) manageAttachments(w);
                    }}
                    onDoubleClick={e => e.stopPropagation()}
                  >
                    <Icon size={15} />
                    {f.n > 1 && f.n}
                  </button>
                ) : c === "analysis" ? (
                  t(sortStatus[w.analysis] || w.analysis)
                ) : w[c] == null || w[c] === "" ? (
                  "—"
                ) : (
                  w[c]
                )}
              </div>
            ))}
          </div>
        );
      })}
      {loading ? (
        <p className="catalog-loading" role="status">
          {t("正在更新馆藏…")}
        </p>
      ) : (
        !rows.length && empty
      )}
    </div>
  );
}
export function ColumnFields({
  pref,
  change,
  layout,
  setWidth,
  density,
  setDensity,
  showDensity = true,
}: any) {
  const [edit, setEdit] = useState<{ column: string; text: string } | null>(
    null,
  );
  const move = (key: string, step: number) => {
    const order = [...pref.order],
      i = order.indexOf(key);
    if (i + step < 0 || i + step >= order.length) return;
    [order[i], order[i + step]] = [order[i + step], order[i]];
    change({ order });
  };
  return (
    <>
      {showDensity && (
        <Field name={t("行密度")}>
          <select
            aria-label={t("行密度")}
            value={density}
            onChange={(e) => setDensity(e.target.value)}
          >
            {[
              ["compact", "紧凑"],
              ["standard", "标准"],
              ["spacious", "宽松"],
            ].map(([k, n]) => (
              <option key={k} value={k}>
                {t(n)}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="column-fields">
        {pref.order.map((key, i) => {
          const { min, max } = columnRange(layout, key);
          const preferred = Number.isFinite(pref.width[key])
            ? pref.width[key]
            : sizes[key][1];
          const width =
            layout.widths[key] ?? Math.min(max, Math.max(min, preferred));
          return (
            <div key={key}>
              <label>
                <input
                  type="checkbox"
                  checked={key === "title" || pref.visible.includes(key)}
                  disabled={key === "title"}
                  onChange={(e) =>
                    change({
                      visible: e.target.checked
                        ? [...pref.visible, key]
                        : pref.visible.filter((c) => c !== key),
                    })
                  }
                />
                {t(columns[key])}
              </label>
              <input
                type="number"
                min={min}
                max={max}
                disabled={min === max}
                aria-label={t("列宽") + " · " + t(columns[key])}
                value={edit?.column === key ? edit.text : width}
                onChange={(e) => setEdit({ column: key, text: e.target.value })}
                onBlur={() => {
                  if (edit?.column !== key) return;
                  setWidth(
                    key,
                    edit.text === "" ? sizes[key][1] : Number(edit.text),
                  );
                  setEdit(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
              <button
                aria-label={t("上移") + " · " + t(columns[key])}
                disabled={!i}
                onClick={() => move(key, -1)}
              >
                <ArrowUp size={14} />
              </button>
              <button
                aria-label={t("下移") + " · " + t(columns[key])}
                disabled={i === pref.order.length - 1}
                onClick={() => move(key, 1)}
              >
                <ArrowDown size={14} />
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}
