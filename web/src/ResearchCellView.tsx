import React, { useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  EyeOff,
  LoaderCircle,
  Play,
  Plus,
  Square,
  ListTree,
} from "lucide-react";
import type { EditorView } from "@uiw/react-codemirror";
import Answer from "./Answer";
import type { MarkdownViewport } from "./markdownViewport";
import { CellUsage } from "./CellUsage";
import CellCodeEditor from "./CellCodeEditor";
import Output, {
  MathOutput,
  type WolframSession,
} from "./ResearchNotebookOutput";
import {
  appendScientificCell,
  wolframPackage,
  type SourceCell,
} from "./researchCells";
import { boxFormula } from "./wolframBoxes";
import { t } from "./locale";
import { tr } from "./writingUtils";
import { fileChatAction, useDesk, type EntryAction } from "./workspaceUI";
import type { Row } from "./shared";

export type NativeResult = { source: string; job: Row };
type Props = {
  viewport?: MarkdownViewport;
  wolframSession?: WolframSession;
  cells: SourceCell[];
  draft: string;
  ext: string;
  editorRuns: (v: EditorView, index: number) => EntryAction[];
  rangeRuns: (i: number) => EntryAction[];
  edit: (s: string) => void;
  locked: boolean;
  busy: boolean;
  executing?: number;
  onSelection: (s: string) => void;
  onCell: (i: number, v?: EditorView) => void;
  canRun: (c: SourceCell) => boolean | undefined;
  pickRuntime: (c: SourceCell) => void;
  executeCell?: (i: number) => void;
  interruptCell: (i: number) => void;
  results: Record<number, NativeResult>;
  imageSource: (s: string) => string | undefined;
};
function cadabraText(s: string) {
  return s
    .replace(/\\(?:algorithm|property)\{([^{}]+)\}\{([^{}]+)\}/g, "## $2")
    .replace(
      /\\(section|subsection|subsubsection)\*?\{([^{}]+)\}/g,
      (_, kind, title) =>
        "#".repeat(kind === "section" ? 2 : kind === "subsection" ? 3 : 4) +
        " " +
        title,
    )
    .replace(
      /\\begin\{(?:dmath|equation|displaymath)\*?\}([\s\S]*?)\\end\{(?:dmath|equation|displaymath)\*?\}/g,
      (_, body) => "$$" + body + "$$",
    );
}
function NativeContent({
  cell: c,
  sourceLine,
  wolfram,
  cadabra,
  pluto,
  imageSource,
}: {
  cell: SourceCell;
  sourceLine?: number;
  wolfram: boolean;
  cadabra: boolean;
  pluto: boolean;
  imageSource: Props["imageSource"];
}) {
  const formula = useMemo(
    () => (wolfram ? boxFormula(c.value) : undefined),
    [wolfram, c.value],
  );
  if (formula) return <MathOutput value={formula} />;
  if (wolfram) {
    if (c.kind === "代码" || c.kind === "输出") return <pre>{c.value}</pre>;
    return (
      <div className="rs-wl-text" data-style={c.nativeType}>
        {c.value}
      </div>
    );
  }
  if (cadabra && c.kind === "输出") {
    if (c.nativeType === "image_png" || c.nativeType === "image_jpeg")
      return (
        <Output
          output={{
            data: {
              [c.nativeType === "image_png" ? "image/png" : "image/jpeg"]:
                c.value,
            },
          }}
        />
      );
    if (c.nativeType === "image_svg")
      return (
        <img
          alt={t("单元输出")}
          src={
            c.value.trim().startsWith("<")
              ? "data:image/svg+xml;charset=utf-8," +
                encodeURIComponent(c.value)
              : "data:image/svg+xml;base64," + c.value
          }
        />
      );
    if (c.nativeType !== "latex_view") return <pre>{c.value}</pre>;
  }
  let value = cadabra
    ? cadabraText(c.value)
    : pluto
      ? c.value
          .trim()
          .replace(/^md"""([\s\S]*)"""$|^md"([\s\S]*)"$/, (_, a, b) => a ?? b)
      : c.value;
  if (!cadabra && !pluto && c.from === 0)
    value = value.replace(
      /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/,
      (block, yaml) => {
        const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(yaml)?.[1];
        return (title ? "# " + title : "") + "\n".repeat(block.split("\n").length - 1);
      },
    );
  return (
    <Answer run={{ answer: value }} sourceLine={sourceLine} open={() => {}} imageSource={imageSource} />
  );
}

export default function ResearchCellView(p: Props) {
  const desk = useDesk();
  const [editing, setEditing] = useState<number | null>(null),
    [active, setActive] = useState<number | null>(null);
  const [fold, setFold] = useState<Set<number>>(new Set()),
    [groupOverrides, setGroupOverrides] = useState<Set<number>>(new Set());
  const pending = useRef(false);
  const wolfram = p.ext === ".nb" || wolframPackage(p.ext),
    cadabra = p.ext === ".cnb",
    pluto = p.ext === ".jl" && /^# ╔═╡/m.test(p.draft);
  const variant = wolfram
    ? "wolfram"
    : cadabra
      ? "cadabra"
      : pluto
        ? "pluto"
        : "chunks";
  const toggle = (
    set: React.Dispatch<React.SetStateAction<Set<number>>>,
    key: number,
  ) =>
    set((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const select = (i: number, edit = false) => {
    setActive(i);
    p.onCell(i);
    if (edit && !p.locked) {
      pending.current = true;
      setEditing(i);
    }
  };
  function write(c: SourceCell, value: string) {
    const newline =
      c.lineBounded && c.to < p.draft.length && value && !value.endsWith("\n")
        ? "\n"
        : "";
    p.edit(
      p.draft.slice(0, c.from) +
        (c.encode ? c.encode(value) : value) +
        newline +
        p.draft.slice(c.to),
    );
  }
  function add(prose: boolean, section = false) {
    const next = appendScientificCell(p.draft, p.ext, prose, section);
    if (next) {
      p.edit(next);
      select(
        !p.draft.trim() && wolframPackage(p.ext) ? 0 : p.cells.length,
        true,
      );
    }
  }
  const sheet = useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    p.viewport?.attach(sheet.current);
    return () => p.viewport?.attach(null);
  }, [p.viewport]);
  const lines = useMemo(() => {
    if (!p.viewport) return;
    let line = 0, newline = p.draft.indexOf("\n");
    const lineAt = (pos: number) => {
      while (newline >= 0 && newline < pos) {
        line++;
        newline = p.draft.indexOf("\n", newline + 1);
      }
      return line;
    };
    return p.cells.map(c => ({ start: lineAt(c.from), end: lineAt(c.to) }));
  }, [p.viewport, p.cells, p.draft]);
  const outline = wolfram
    ? p.cells.flatMap((c, i) => {
        if (
          [
            "Title",
            "Chapter",
            "Section",
            "Subsection",
            "Subsubsection",
          ].includes(c.nativeType)
        )
          return [{ i, label: c.value }];
        const definition =
          c.kind === "代码" &&
          /^\s*([\p{L}$][\p{L}\p{N}$`]*)(?:\s*\[.*?\])?\s*:?=(?!=)/mu.exec(
            c.value,
          );
        return definition ? [{ i, label: definition[1] }] : [];
      })
    : [];
  function goTo(i: number) {
    setGroupOverrides((old) => {
      const next = new Set(old);
      for (const g of p.cells[i]?.groups || []) {
        if (g.closed) next.add(g.id);
        else next.delete(g.id);
      }
      return next;
    });
    select(i);
    requestAnimationFrame(() => {
      const cell = sheet.current?.querySelector<HTMLElement>(
        '[data-native-index="' + i + '"]',
      );
      cell?.focus({ preventScroll: true });
      cell?.scrollIntoView({ block: "nearest" });
    });
  }
  return (
    <div ref={sheet} className="rs-science-notebook" data-format={variant}>
      {wolfram && !!outline.length && (
        <label className="rs-wl-outline">
          <ListTree size={14} />
          <select
            aria-label={t("跳转到章节或定义")}
            value=""
            onChange={(e) => goTo(Number(e.target.value))}
          >
            <option value="" disabled>
              {t("跳转到章节或定义")}
            </option>
            {outline.map(({ i, label }) => (
              <option key={i} value={i}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {p.cells.map((c, i) => {
        const code = c.kind === "代码",
          output = c.kind === "输出";
        if (
          cadabra &&
          output &&
          c.parent != null &&
          p.results[c.parent]?.source === p.cells[c.parent]?.value
        )
          return null;
        if (output && p.ext === ".nb") {
          const group = c.groups?.at(-1);
          if (
            group &&
            p.cells[group.start]?.kind === "代码" &&
            p.results[group.start]?.source === p.cells[group.start].value
          )
            return null;
        }
        if (
          c.groups?.some(
            (g) => g.start !== i && g.closed !== groupOverrides.has(g.id),
          )
        )
          return null;
        const runnable = code ? p.canRun(c) : undefined;
        const richBox = wolfram && /^\s*(BoxData|RowBox)\[/.test(c.value);
        const showEditor = editing === i || (code && !richBox && !fold.has(i));
        const range = lines && (code || showEditor) ? lines[i] : undefined;
        function extraActions(): EntryAction[] {
          const items: EntryAction[] = [];
          if (!p.locked && (wolfram || cadabra || pluto)) {
            items.push(
              {
                label: tr("Append input cell", "在末尾添加输入单元"),
                disabled: p.busy,
                run: () => add(false),
              },
              {
                label: tr("Append text cell", "在末尾添加文本单元"),
                disabled: p.busy,
                run: () => add(true),
              },
            );
            if (wolframPackage(p.ext))
              items.push({
                label: t("程序包章节"),
                disabled: p.busy,
                run: () => add(true, true),
              });
          }
          if (pluto && code)
            items.push({
              label: t(fold.has(i) ? "展开输入" : "折叠输入"),
              run: () => toggle(setFold, i),
            });
          return items;
        }
        const result =
          p.results[i]?.source === c.value ? p.results[i].job : undefined;
        const count = result?.cell_counts?.find((n) => n != null);
        const resultView = result && (
          <div className="rs-native-result" aria-label={t("单元输出")}>
            {p.executing !== i && <CellUsage usage={result.resources} />}
            {wolfram &&
              count != null &&
              result.cell_outputs
                ?.flat()
                .some((o) => o.output_type === "execute_result") && (
                <span className="rs-wl-out-label">Out[{count}]=</span>
              )}
            {result.cell_outputs?.flat().map((o, j) => (
              <Output
                key={j}
                output={o}
                session={
                  p.wolframSession?.session === result.kernel_session
                    ? p.wolframSession
                    : undefined
                }
              />
            ))}
            {result.stdout && <pre>{result.stdout}</pre>}
            {result.status === "succeeded" && result.stderr && !result.error ? (
              <Output
                output={{
                  output_type: "stream",
                  name: "stderr",
                  text: result.stderr,
                }}
              />
            ) : (
              (result.stderr || result.error) && (
                <pre className="rs-cell-error">
                  {result.stderr || result.error}
                </pre>
              )
            )}
          </div>
        );
        return (
          <section
            key={c.id || i}
            className="rs-native-cell rs-nb-cell"
            data-kind={code ? "code" : output ? "output" : "prose"}
            data-active={active === i || undefined}
            data-native-index={i}
            data-md-line={range && range.start - (code ? 1 : 0)}
            data-md-end={range && range.end + (code ? 1 : 0)}
            data-running={p.executing === i || undefined}
            aria-label={t("单元 {n}", { n: i + 1 })}
            onPointerDownCapture={() => select(i)}
            onContextMenu={(e) => {
              if (
                e.defaultPrevented ||
                (e.target as HTMLElement).closest(
                  ".cm-editor,.rs-native-result",
                ) ||
                window.getSelection()?.toString()
              )
                return;
              e.preventDefault();
              const send = fileChatAction(desk, e.currentTarget);
              desk.setMenu({
                editor: true,
                x: e.clientX,
                y: e.clientY,
                origin: e.currentTarget,
                actions: [
                  ...(send ? [send] : []),
                  {
                    label: tr("Copy cell contents", "复制单元格内容"),
                    run: () => navigator.clipboard.writeText(c.value),
                  },
                  ...(!output && !p.locked
                    ? [{ label: t("编辑单元"), run: () => select(i, true) }]
                    : []),
                  ...(runnable !== undefined && !p.locked
                    ? [
                        {
                          label: t("运行当前单元"),
                          disabled: p.busy,
                          run: () =>
                            runnable ? p.executeCell?.(i) : p.pickRuntime(c),
                        },
                      ]
                    : []),
                  ...p.rangeRuns(i),
                  ...extraActions(),
                ],
              });
            }}
            onKeyDown={(e) => {
              if (
                (e.key === "Escape" ||
                  (e.key === "Enter" &&
                    (e.shiftKey || e.metaKey || e.ctrlKey))) &&
                editing === i &&
                !code
              ) {
                e.preventDefault();
                setEditing(null);
                e.currentTarget.focus();
              }
            }}
            tabIndex={-1}
          >
            {pluto && resultView}
            {(code || wolfram) && (
              <div className="rs-science-controls">
                {wolfram && (
                  <span className="rs-wl-prompt">
                    {code && count != null
                      ? "In[" + count + "]:="
                      : c.label || (code ? "In[ ]:=" : output ? "Out[ ]=" : "")}
                  </span>
                )}
                {runnable !== undefined && !p.locked && (
                  <div className="rs-native-run">
                    <button
                      type="button"
                      disabled={p.busy}
                      title={t(runnable ? "运行单元" : "选择运行程序")}
                      aria-label={t(runnable ? "运行单元" : "选择运行程序")}
                      onClick={() =>
                        runnable ? p.executeCell?.(i) : p.pickRuntime(c)
                      }
                    >
                      {p.executing === i ? (
                        <LoaderCircle size={14} />
                      ) : (
                        <Play size={14} />
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={t("中断单元")}
                      title={t("中断单元")}
                      disabled={p.executing !== i}
                      onClick={() => p.interruptCell(i)}
                    >
                      <Square size={12} />
                    </button>
                  </div>
                )}
                {code && pluto && (
                  <button
                    type="button"
                    aria-label={t(fold.has(i) ? "展开输入" : "折叠输入")}
                    onClick={() => {
                      setEditing(null);
                      toggle(setFold, i);
                    }}
                  >
                    {fold.has(i) ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                )}
                {code && variant === "chunks" && (
                  <span>{c.language.replace(/^\./, "")}</span>
                )}
              </div>
            )}
            {!(code && pluto && fold.has(i)) && (
              <div
                className="rs-native-body"
                onDoubleClick={() => select(i, true)}
              >
                {showEditor ? (
                  <CellCodeEditor
                    count={p.cells.length}
                    index={i}
                    current={active === i || editing === i}
                    compact
                    value={c.value}
                    language={
                      c.kind === "Markdown"
                        ? "markdown"
                        : !code && wolfram
                          ? "text"
                          : c.language
                    }
                    contextActions={(view) => [
                      ...p.editorRuns(view, i),
                      ...extraActions(),
                    ]}
                    locked={p.locked}
                    label={t("单元内容") + " " + (i + 1)}
                    onReady={(view) => {
                      if (pending.current && editing === i) {
                        pending.current = false;
                        view.focus();
                      }
                    }}
                    onActive={(view) => {
                      setActive(i);
                      p.onCell(i, view);
                    }}
                    onChange={(v) => write(c, v)}
                    onSelection={p.onSelection}
                  />
                ) : (
                  <NativeContent
                    cell={c}
                    sourceLine={lines?.[i].start}
                    wolfram={wolfram}
                    cadabra={cadabra}
                    pluto={pluto}
                    imageSource={p.imageSource}
                  />
                )}
                {!showEditor && !p.locked && (
                  <button
                    type="button"
                    className="rs-edit-native"
                    aria-label={t("编辑单元")}
                    title={t("编辑单元")}
                    onClick={() => select(i, true)}
                  >
                    <Code2 size={13} />
                  </button>
                )}
              </div>
            )}
            {!pluto && resultView}
            {wolfram && (
              <div className="rs-wl-brackets">
                <span className="rs-wl-bracket" aria-hidden="true" />
                {[...(c.groups || [])].reverse().map((g) => (
                  <button
                    type="button"
                    key={g.id}
                    className="rs-wl-bracket"
                    data-start={g.start === i || undefined}
                    data-end={
                      g.end === i ||
                      g.closed !== groupOverrides.has(g.id) ||
                      undefined
                    }
                    aria-label={t(
                      g.closed !== groupOverrides.has(g.id)
                        ? "展开单元组"
                        : "折叠单元组",
                    )}
                    aria-expanded={g.closed === groupOverrides.has(g.id)}
                    title={t("双击折叠或展开单元组")}
                    onClick={(e) => {
                      if (!e.detail) toggle(setGroupOverrides, g.id);
                    }}
                    onDoubleClick={() => toggle(setGroupOverrides, g.id)}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
      {(wolfram || cadabra || pluto) && !p.locked && (
        <div className="rs-native-add">
          <button type="button" onClick={() => add(false)}>
            <Plus size={13} />
            {t("输入单元")}
          </button>
          <button type="button" onClick={() => add(true)}>
            <Plus size={13} />
            {cadabra ? "LaTeX" : pluto ? "Markdown" : t("文本单元")}
          </button>
          {wolframPackage(p.ext) && (
            <button type="button" onClick={() => add(true, true)}>
              <Plus size={13} />
              {t("程序包章节")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
