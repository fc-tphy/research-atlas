import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorView } from "@codemirror/view";
import { tr } from "./writingUtils";
import { moreActions } from "./EditorMenu";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Cpu,
  Ellipsis,
  GripVertical,
  ListCollapse,
  LoaderCircle,
  Play,
  ListVideo,
  Plus,
  Power,
  RotateCcw,
  Square,
  CircleAlert,
  Trash2,
  Unplug,
} from "lucide-react";
import Answer from "./Answer";
import { treeDragImage } from "./treeDrag";
import ResearchCodeEditor from "./ResearchCodeEditor";
import CellCodeEditor, { cellText, NotebookRow } from "./CellCodeEditor";
import Output, { asText, notebookImage } from "./ResearchNotebookOutput";
import { t } from "./locale";
import { CellUsage } from "./CellUsage";
import {
  cellRangeActions,
  readNotebook,
  type CellPreview,
  type RunTarget,
} from "./researchExecution";
import { fileChatAction, selectedText, useDesk, type EntryAction } from "./workspaceUI";

type Kind = "code" | "markdown" | "raw";
type Cell = {
  id?: string;
  cell_type: Kind;
  metadata: Record<string, any>;
  source: string | string[];
  execution_count?: number;
  outputs?: any[];
  attachments?: Record<string, Record<string, unknown>>;
};
type Props = {
  toolbarHost: HTMLDivElement | null;
  session?: import("./ResearchNotebookOutput").WolframSession;
  draft: string;
  locked: boolean;
  book: ReturnType<typeof readNotebook>;
  change: (value: string, book?: ReturnType<typeof readNotebook>) => void;
  onSelection: (value: string) => void;
  kernelLanguage?: string;
  source: boolean;
  onCell: (index: number, view?: EditorView) => void;
  runtimeLabel: string;
  runtimePath: string;
  pickKernel: () => void;
  canRun: boolean;
  running: boolean;
  sending: boolean;
  executing?: number;
  previews?: Record<string, CellPreview>;
  samples?: Record<string, CellPreview>;
  externalKernel?: boolean;
  kernel?: { owned?: boolean };
  closeKernel: () => void;
  control: (operation: string, cellIndex?: number) => void;
  run: (target: RunTarget) => Promise<boolean>;
  selectedCode: (index: number) => RunTarget | null;
  runOptions: (button: HTMLElement, index: number, ranges: EntryAction[]) => void;
  imageSource: (path: string) => string | undefined;
};
function Tool({
  label,
  icon,
  action,
  disabled,
  children,
  className,
}: {
  label: string;
  icon: React.ReactNode;
  action: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={className}
      title={t(label)}
      aria-label={t(label)}
      disabled={disabled}
      onClick={action}
    >
      {icon}
      {children && <span>{children}</span>}
    </button>
  );
}
const makeCell = (kind: Kind, ids: boolean): Cell => ({
  ...(ids ? { id: crypto.randomUUID().slice(0, 8) } : {}),
  cell_type: kind,
  metadata: {},
  source: "",
  ...(kind === "code" ? { execution_count: null, outputs: [] } : {}),
});
const cleanOutput = (c: Cell): Cell =>
  c.cell_type === "code" ? { ...c, execution_count: null, outputs: [] } : c;
const CLIP = "application/x-atlas-notebook-cells";
type Edit = { before: Cell[]; after: Cell[]; index: number };

export default function ResearchNotebook(p: Props) {
  const { book } = p;
  const cells: Cell[] = book?.cells || [];
  const latest = useRef(book);
  latest.current = book;
  const list = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<number[]>([0]);
  const [active, setActive] = useState(0),
    [editing, setEditing] = useState<number | null>(null);
  const [foldInput, setFoldInput] = useState<Set<number>>(new Set()),
    [foldOutput, setFoldOutput] = useState<Set<number>>(new Set());
  const [lineNumbers, setLineNumbers] = useState(false),
    [lineOverrides, setLineOverrides] = useState<Set<number>>(new Set());
  const [drop, setDrop] = useState<number | null>(null);
  const lastD = useRef(0),
    anchor = useRef(0),
    pendingFocus = useRef<{ index: number; edit: boolean } | null>(null);
  const history = useRef<{ undo: Edit[]; redo: Edit[] }>({
    undo: [],
    redo: [],
  });
  const dragging = useRef<number[] | null>(null);
  const desk = useDesk();
  const busy = p.sending || p.running;
  const lang =
    p.kernelLanguage ||
    book?.metadata?.language_info?.name ||
    book?.metadata?.kernelspec?.language ||
    "python";
  const cellNode = (index: number) =>
    list.current?.querySelector<HTMLElement>('[data-nb-index="' + index + '"]');
  const select = (
    index: number,
    edit = false,
    focus = false,
    selection = [index],
  ) => {
    setSelected(selection);
    setActive(index);
    setEditing(edit ? index : null);
    p.onCell(index);
    if (focus) {
      pendingFocus.current = { index, edit };
    }
  };
  // Restore focus after React has placed the new cell nodes and before the next keystroke.
  useLayoutEffect(() => {
    const request = pendingFocus.current;
    if (!request) return;
    const node = cellNode(request.index);
    const target = request.edit
      ? node?.querySelector<HTMLElement>(".cm-content")
      : node || list.current;
    if (!target) return;
    pendingFocus.current = null;
    target.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "nearest" });
  });
  useEffect(() => {
    if (active >= cells.length && cells.length) select(cells.length - 1);
  }, [cells.length]);
  const serialize = (value: any) => {
    const indent =
      /\n([ \t]+)"/.exec(p.draft)?.[1] ||
      (p.draft.includes("\n") ? " " : undefined);
    const text =
      JSON.stringify(value, null, indent) +
      (p.draft.endsWith("\n") ? "\n" : "");
    p.change(text, value);
  };
  function write(next: Cell[], record = true) {
    if (p.locked || !latest.current) return;
    const before = latest.current.cells;
    if (record) {
      history.current.undo.push({ before, after: next, index: active });
      if (history.current.undo.length > 40) history.current.undo.shift();
      history.current.redo = [];
    }
    const nextBook = { ...latest.current, cells: next };
    latest.current = nextBook;
    serialize(nextBook);
  }
  function structural(
    next: Cell[],
    index: number,
    edit = false,
    selection = [index],
  ) {
    setFoldInput(new Set());
    setFoldOutput(new Set());
    setLineOverrides(new Set());
    write(next);
    anchor.current = index;
    select(index, edit, true, selection);
  }
  function undo(redo = false) {
    const h = history.current;
    const from = redo ? h.redo : h.undo,
      to = redo ? h.undo : h.redo;
    const op = from.at(-1);
    if (!op) return;
    const expected = redo ? op.before : op.after;
    if (
      latest.current.cells !== expected &&
      JSON.stringify(latest.current.cells) !== JSON.stringify(expected)
    )
      return;
    from.pop();
    to.push(op);
    const next = redo ? op.after : op.before;
    write(next, false);
    select(Math.max(0, Math.min(op.index, next.length - 1)), false, true);
  }
  function insert(index: number, kind: Kind, items?: Cell[]) {
    const current: Cell[] = latest.current.cells;
    const ids = latest.current.nbformat_minor >= 5;
    const fresh = items
      ? items.map((c) => {
          const copy = structuredClone(c);
          if (ids) copy.id = crypto.randomUUID().slice(0, 8);
          else delete copy.id;
          return copy;
        })
      : [makeCell(kind, ids)];
    const at = Math.max(0, Math.min(index, current.length));
    structural(
      [...current.slice(0, at), ...fresh, ...current.slice(at)],
      at,
      !items,
    );
  }
  function remove(indices = selected) {
    const next = cells.filter((_, i) => !indices.includes(i));
    structural(
      next,
      Math.max(0, Math.min(Math.min(...indices), next.length - 1)),
    );
  }
  function convert(kind: Kind, indices = selected) {
    if (indices.every((i) => cells[i]?.cell_type === kind)) return;
    write(
      cells.map((c, i) => {
        if (!indices.includes(i) || c.cell_type === kind) return c;
        const { outputs, execution_count, attachments, ...rest } = c;
        return {
          ...rest,
          cell_type: kind,
          ...(kind === "code"
            ? { outputs: [], execution_count: null }
            : attachments
              ? { attachments }
              : {}),
        };
      }),
    );
    select(active, kind !== "markdown", true, indices);
  }
  function move(indices: number[], destination: number) {
    const picked = cells.filter((_, i) => indices.includes(i));
    const remaining = cells.filter((_, i) => !indices.includes(i));
    const at = destination - indices.filter((i) => i < destination).length;
    const next = [...remaining.slice(0, at), ...picked, ...remaining.slice(at)];
    if (next.every((c, i) => c === cells[i])) return;
    const group = picked.map((_, i) => at + i);
    structural(next, at, false, group);
  }
  function updateSource(index: number, text: string) {
    const now: Cell[] = latest.current.cells;
    write(
      now.map((c, i) =>
        i === index
          ? {
              ...c,
              source: Array.isArray(c.source)
                ? text.match(/[^\n]*\n|[^\n]+$/g) || []
                : text,
            }
          : c,
      ),
      false,
    );
  }
  function toggle(
    set: React.Dispatch<React.SetStateAction<Set<number>>>,
    index: number,
  ) {
    set((old) => {
      const next = new Set(old);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }
  async function evaluate(
    i: number,
    step: "stay" | "next" | "insert" = "stay",
    useSelection = false,
  ) {
    const c = cells[i];
    if (!c) return;
    if (c.cell_type === "code") {
      if (busy) return;
      if (!p.canRun) {
        p.pickKernel();
        return;
      }
      const multiple =
        !useSelection && selected.includes(i) && selected.length > 1;
      const target: RunTarget = multiple
        ? { mode: "cells", indices: selected }
        : (useSelection && p.selectedCode(i)) || { mode: "cell", index: i };
      if (!(await p.run(target))) return;
    } else if (editing === i) select(i, false, true);
    if (!list.current || p.locked) return;
    if (
      step === "insert" ||
      (step === "next" && i + 1 >= latest.current.cells.length)
    )
      insert(i + 1, "code");
    else if (step === "next")
      select(i + 1, latest.current.cells[i + 1]?.cell_type === "code", true);
  }
  function rangeActions(i: number): EntryAction[] {
    if (p.locked || !cells[i]) return [];
    const indices = cells.flatMap((c, n) =>
      c.cell_type === "code" && asText(c.source).trim() ? [n] : [],
    );
    const run = (indices: number[]) =>
      p.canRun ? void p.run({ mode: "cells", indices }) : p.pickKernel();
    const items = cellRangeActions(i, indices, busy, run);
    if (selected.length > 1 && selected.includes(i)) {
      const group = new Set(selected);
      const chosen = indices.filter(n => group.has(n));
      items.unshift({
        label: t("运行选中单元"), disabled: busy || !chosen.length,
        run: () => run(chosen),
      });
    }
    return items;
  }
  function menu(at: HTMLElement, actions: EntryAction[]) {
    const rect = at.getBoundingClientRect();
    desk.setMenu({ x: rect.left, y: rect.bottom, origin: at, actions });
  }
  function canMerge(i: number) {
    const a = cells[i],
      b = cells[i + 1];
    // Never discard a Markdown attachment with a conflicting name.
    return (
      !!b &&
      a.cell_type === b.cell_type &&
      !Object.keys(b.attachments || {}).some((key) =>
        Object.hasOwn(a.attachments || {}, key),
      )
    );
  }
  function split(i: number, view: EditorView) {
    if (busy || p.locked || !view.dom.isConnected) return;
    const current: Cell[] = latest.current.cells;
    const cell = current[i],
      text = asText(cell.source);
    if (text.replace(/\r\n?/g, "\n") !== view.state.doc.toString()) return;
    const offset = view.state.selection.main.head;
    const before = view.state.sliceDoc(0, offset);
    // Convert the editor offset to the original CRLF source offset.
    const at =
      offset +
      (text.includes("\r")
        ? (text.match(/\r\n|\r|\n/g) || [])
            .slice(0, before.split("\n").length - 1)
            .filter((s) => s === "\r\n").length
        : 0);
    // A split at either edge of a line break consumes just the separator.
    const head = text.slice(0, at),
      tail = text.slice(at);
    const left = cleanOutput({
      ...cell,
      source: head.replace(/(?:\r\n|\r|\n)$/, ""),
    });
    const right = {
      ...makeCell(cell.cell_type, latest.current.nbformat_minor >= 5),
      source: /[\r\n]$/.test(head) ? tail : tail.replace(/^(?:\r\n|\r|\n)/, ""),
    };
    if (cell.attachments) {
      // Keep unrelated or shared attachments available when splitting prose.
      const keep = Object.fromEntries(
        Object.entries(cell.attachments).filter(([key]) =>
          right.source.includes("attachment:" + key),
        ),
      );
      if (Object.keys(keep).length) right.attachments = keep;
      left.attachments = Object.fromEntries(
        Object.entries(cell.attachments).filter(
          ([key]) =>
            !Object.hasOwn(keep, key) ||
            asText(left.source).includes("attachment:" + key),
        ),
      );
    }
    structural(
      [...current.slice(0, i), left, right, ...current.slice(i + 1)],
      i + 1,
      true,
    );
  }
  function merge(i: number) {
    if (busy || p.locked || !canMerge(i)) return;
    const a = cells[i],
      b = cells[i + 1];
    const merged = cleanOutput({
      ...a,
      metadata: { ...b.metadata, ...a.metadata },
      source: asText(a.source) + "\n" + asText(b.source),
    });
    if (a.attachments || b.attachments)
      merged.attachments = { ...a.attachments, ...b.attachments };
    structural([...cells.slice(0, i), merged, ...cells.slice(i + 2)], i, true);
  }
  function editorActions(i: number, view: EditorView): EntryAction[] {
    const extra: EntryAction[] = [];
    if (!p.locked && cells[i].cell_type === "code") {
      const sel = view.state.selection.main;
      const span = sel.empty ? view.state.doc.lineAt(sel.head) : sel;
      if (view.state.sliceDoc(span.from, span.to).trim())
        extra.push({
          label: t(sel.empty ? "运行当前行" : "运行选区"),
          disabled: busy,
          run: () =>
            p.canRun
              ? void p.run({
                  mode: sel.empty ? "line" : "selection",
                  index: i,
                  range: { from: span.from, to: span.to },
                })
              : p.pickKernel(),
        });
      extra.push({
        label: t("运行当前单元"),
        disabled: busy,
        run: () => p.canRun ? void p.run({mode: "cell", index: i}) : p.pickKernel(),
      });
      if (p.executing === i)
        extra.push({
          label: t("中断单元"),
          disabled: p.sending,
          run: () => p.control("interrupt", i),
        });
    }
    extra.push(...rangeActions(i));
    if (!p.locked)
      extra.push({
        label: tr("Split cell at cursor", "在光标处分割单元格"),
        shortcut: /Mac/.test(navigator.platform) ? "⇧⌘−" : "Ctrl+Shift+−",
        disabled: busy,
        run: () => split(i, view),
      });
    extra.push(moreActions(tr("Cell actions", "单元格操作"), actions(i, false)));
    return extra;
  }
  function actions(i: number, includeRun = true): EntryAction[] {
    const group = selected.includes(i) ? selected : [i],
      low = Math.min(...group),
      high = Math.max(...group);
    const changeDisabled = p.locked || busy;
    return [
      ...(includeRun && cells[i].cell_type === "code"
        ? [
            {
              label: t("运行当前单元"),
              disabled: changeDisabled,
              run: () => p.canRun ? void p.run({mode: "cell", index: i}) : p.pickKernel(),
            },
          ]
        : []),
      ...(includeRun ? rangeActions(i) : []),
      {
        label: t("在上方插入代码单元"),
        divider: true,
        disabled: changeDisabled,
        run: () => insert(low, "code"),
      },
      {
        label: tr("Insert code below", "在下方插入代码单元"),
        disabled: changeDisabled,
        run: () => insert(high + 1, "code"),
      },
      {
        label: tr("Insert Markdown below", "在下方插入 Markdown 单元"),
        disabled: changeDisabled,
        run: () => insert(high + 1, "markdown"),
      },
      {
        label: tr("Merge with previous cell", "与上一个单元格合并"),
        disabled: changeDisabled || !i || !canMerge(i - 1),
        run: () => merge(i - 1),
      },
      {
        label: tr("Merge with next cell", "与下一个单元格合并"),
        disabled: changeDisabled || !canMerge(i),
        run: () => merge(i),
      },
      {
        label: tr("Copy cell contents", "复制单元格内容"),
        run: () =>
          navigator.clipboard.writeText(
            group.map((j) => asText(cells[j].source)).join("\n\n"),
          ),
      },
      {
        label: t("复制单元副本"),
        disabled: changeDisabled,
        run: () =>
          insert(
            high + 1,
            "code",
            group.map((j) => cells[j]),
          ),
      },
      {
        label: tr("Move cell up", "上移单元格"),
        disabled: changeDisabled || !low,
        run: () => move(group, low - 1),
      },
      {
        label: tr("Move cell down", "下移单元格"),
        disabled: changeDisabled || high === cells.length - 1,
        run: () => move(group, high + 2),
      },
      ...(["code", "markdown", "raw"] as const)
        .filter((k) => k !== cells[i].cell_type)
        .map((k) => ({
          label:
            tr("Convert to ", "转换为") +
            (k === "code"
              ? tr("code", "代码")
              : k === "raw"
                ? tr("raw text", "纯文本")
                : "Markdown"),
          disabled:
            changeDisabled ||
            (k === "code" && !!Object.keys(cells[i].attachments || {}).length),
          run: () => convert(k, [i]),
        })),
      { label: t("切换行号"), run: () => toggle(setLineOverrides, i) },
      {
        label: t("清除单元输出"),
        disabled:
          changeDisabled || !group.some((j) => cells[j]?.outputs?.length),
        run: () =>
          write(cells.map((c, j) => (group.includes(j) ? cleanOutput(c) : c))),
      },
      {
        label: tr("Undo cell change", "撤销单元格操作"),
        divider: true,
        disabled: changeDisabled || !history.current.undo.length,
        run: () => undo(),
      },
      {
        label: tr("Redo cell change", "重做单元格操作"),
        disabled: changeDisabled || !history.current.redo.length,
        run: () => undo(true),
      },
      {
        label: t("删除单元"),
        disabled: changeDisabled,
        run: () => remove(group),
      },
    ];
  }
  function choose(i: number, e: React.MouseEvent) {
    if (
      window.getSelection()?.toString() &&
      (e.target as HTMLElement).closest(".rs-nb-markdown")
    )
      return;
    if (e.shiftKey) {
      const a = anchor.current;
      select(
        i,
        false,
        true,
        cells
          .map((_, j) => j)
          .filter((j) => j >= Math.min(a, i) && j <= Math.max(a, i)),
      );
    } else if (e.ctrlKey || e.metaKey) {
      const next = selected.includes(i)
        ? selected.filter((n) => n !== i)
        : [...selected, i];
      select(i, false, true, next.length ? next.sort((a, b) => a - b) : [i]);
      anchor.current = i;
    } else {
      anchor.current = i;
      select(i, false, true);
    }
  }
  function keys(e: React.KeyboardEvent) {
    const el = e.target as HTMLElement;
    if (
      e.nativeEvent.isComposing ||
      el.closest("button,select,input,.cm-search,.cm-tooltip")
    )
      return;
    const index = Number(
      el.closest<HTMLElement>("[data-nb-index]")?.dataset.nbIndex ?? active,
    );
    const inEditor = !!el.closest(".cm-content");
    const mod = e.metaKey || e.ctrlKey,
      k = e.key.toLowerCase();
    const handle = (fn: () => unknown) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    if (
      inEditor &&
      mod &&
      e.shiftKey &&
      (e.code === "Minus" || k === "_" || k === "-")
    ) {
      const view = EditorView.findFromDOM(el);
      if (view) return handle(() => split(index, view));
    }
    if (k === "escape" && inEditor)
      return handle(() => select(index, false, true));
    if (k === "enter" && (mod || e.shiftKey || e.altKey))
      return handle(
        () =>
          void evaluate(
            index,
            e.altKey ? "insert" : e.shiftKey ? "next" : "stay",
            inEditor && !e.altKey,
          ),
      );
    if (inEditor) return;
    if ((mod && k === "z") || (!mod && k === "z"))
      return handle(() => !p.locked && undo(e.shiftKey));
    if (mod) return;
    if (e.altKey && (k === "arrowup" || k === "arrowdown") && !p.locked) {
      return handle(() =>
        move(
          selected,
          k === "arrowup"
            ? Math.max(0, Math.min(...selected) - 1)
            : Math.min(cells.length, Math.max(...selected) + 2),
        ),
      );
    }
    if (k === "arrowup" || k === "k" || k === "arrowdown" || k === "j") {
      const at = Math.max(
        0,
        Math.min(
          cells.length - 1,
          index + (k === "k" || k === "arrowup" ? -1 : 1),
        ),
      );
      return handle(() => {
        if (!e.shiftKey) anchor.current = at;
        select(
          at,
          false,
          true,
          e.shiftKey
            ? cells.flatMap((_, j) =>
                j >= Math.min(anchor.current, at) &&
                j <= Math.max(anchor.current, at)
                  ? [j]
                  : [],
              )
            : [at],
        );
      });
    }
    if (k === "l")
      return handle(() =>
        e.shiftKey
          ? (setLineNumbers((v) => !v), setLineOverrides(new Set()))
          : toggle(setLineOverrides, index),
      );
    if (p.locked) return;
    if (k === "enter") return handle(() => select(index, true, true));
    if (k === "a" || k === "b")
      return handle(() => insert(index + (k === "b" ? 1 : 0), "code"));
    if (k === "m" || k === "y")
      return handle(() => convert(k === "m" ? "markdown" : "code"));
    if (k === "d") {
      const now = performance.now();
      handle(() => {
        if (lastD.current && now - lastD.current < 800) remove();
        lastD.current = now;
      });
    } else lastD.current = 0;
  }
  function clipboard(e: React.ClipboardEvent, op: "copy" | "cut" | "paste") {
    if (
      (e.target as HTMLElement).closest(".cm-editor,input,textarea") ||
      window.getSelection()?.toString() ||
      (p.locked && op !== "copy")
    )
      return;
    if (op === "paste") {
      const raw = e.clipboardData.getData(CLIP);
      if (!raw || busy) return;
      try {
        const rows = JSON.parse(raw);
        if (
          !readNotebook(JSON.stringify({ nbformat: 4, cells: rows })) ||
          !rows.length
        )
          return;
        e.preventDefault();
        insert(active + 1, "code", rows);
      } catch {}
    } else {
      const items = selected.map((i) => cells[i]).filter(Boolean);
      if (!items.length) return;
      e.preventDefault();
      e.clipboardData.setData(CLIP, JSON.stringify(items));
      e.clipboardData.setData(
        "text/plain",
        items.map((c) => asText(c.source)).join("\n\n"),
      );
      if (op === "cut" && !busy) remove();
    }
  }
  if (p.source || !book)
    return (
      <ResearchCodeEditor
        value={p.draft}
        language="json"
        label={t("Notebook 源码")}
        locked={p.locked}
        onChange={p.change}
        onSelection={p.onSelection}
      />
    );
  function cellDrop(e: React.DragEvent, index: number, between = false) {
    if (!dragging.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    const r = e.currentTarget.getBoundingClientRect();
    const at = index + Number(!between && e.clientY >= r.y + r.height / 2);
    if (e.type === "drop") {
      move(dragging.current, at);
      dragging.current = null;
      setDrop(null);
    } else setDrop(at);
  }
  const insertBar = (at: number, near = true) => (
    <div
      className="rs-nb-insert"
      data-empty={!cells.length || undefined}
      data-drop={drop === at || undefined}
      onDragOverCapture={(e) => cellDrop(e, at, true)}
      onDropCapture={(e) => cellDrop(e, at, true)}
    >
      {near && !p.locked && (
        <>
          <Tool
            label="插入代码单元"
            icon={<Plus size={13} />}
            action={() => insert(at, "code")}
          >
            {t("代码")}
          </Tool>
          <Tool
            label="插入 Markdown 单元"
            icon={<Plus size={13} />}
            action={() => insert(at, "markdown")}
          >
            Markdown
          </Tool>
        </>
      )}
    </div>
  );
  const disconnect = p.kernel ? !p.kernel.owned : p.externalKernel;
  const kernelAction = disconnect ? "断开内核连接" : "关闭内核";
  const toolbarActions = [
    {
      label: "添加代码单元",
      icon: <FileCode2 />,
      text: t("代码"),
      className: "rs-nb-add-code",
      run: () => insert(cells.length ? active + 1 : 0, "code"),
    },
    {
      label: "添加 Markdown 单元",
      icon: <FileText />,
      text: "Markdown",
      className: "rs-nb-add-md",
      run: () => insert(cells.length ? active + 1 : 0, "markdown"),
    },
    {
      label: "运行全部单元",
      icon: <ListVideo />,
      text: t("全部运行"),
      className: "rs-nb-run-all",
      disabled: busy || !cells.some((c) => c.cell_type === "code"),
      run: () => (p.canRun ? void p.run({ mode: "all" }) : p.pickKernel()),
    },
    {
      label: "运行选项",
      icon: <ChevronDown />,
      className: "rs-nb-options",
      run: (el: HTMLElement) => p.runOptions(el, active, rangeActions(active)),
    },
    {
      label: "中断运行",
      icon: <Square />,
      text: t("中断"),
      className: "rs-nb-stop",
      disabled: !p.running || p.sending,
      run: () => p.control("interrupt"),
    },
    {
      label: "重启内核",
      icon: <RotateCcw />,
      text: t("重启内核"),
      disabled: p.sending || !p.canRun || p.externalKernel,
      run: () => p.control(p.kernel ? "restart" : "start"),
    },
    {
      label: kernelAction,
      icon: disconnect ? <Unplug /> : <Power />,
      text: t(kernelAction),
      className: "rs-nb-power",
      disabled: p.sending || !p.kernel,
      run: p.closeKernel,
    },
    {
      label: "清除所有输出",
      icon: <ListCollapse />,
      text: undefined,
      disabled:
        busy ||
        !cells.some((c) => c.outputs?.length || c.execution_count != null),
      run: () => write(cells.map(cleanOutput)),
    },
  ];
  return (
    <>
      {p.toolbarHost &&
        createPortal(
          <div
            className="rs-nb-toolbar"
            role="toolbar"
            aria-label={t("Notebook 工具栏")}
          >
            {!p.locked && (
              <div className="rs-nb-actions">
                {toolbarActions.map((item, i) => (
                  <React.Fragment key={item.label}>
                    {i === 2 && <i aria-hidden="true" />}
                    <Tool
                      className={item.className || "rs-nb-secondary"}
                      label={item.label}
                      icon={item.icon}
                      disabled={item.disabled}
                      action={(e) => item.run(e.currentTarget)}
                    >
                      {item.text}
                    </Tool>
                  </React.Fragment>
                ))}
                <Tool
                  className="rs-nb-more"
                  label="更多 Notebook 操作"
                  icon={<Ellipsis />}
                  action={(e) => {
                    const button = e.currentTarget;
                    const buttons =
                      button.parentElement!.querySelectorAll("button");
                    menu(
                      button,
                      toolbarActions
                        .filter((_, i) => !buttons[i]?.getClientRects().length)
                        .map(({ label, disabled, run }) => ({
                          label: t(label),
                          disabled,
                          run: () => run(button),
                        })),
                    );
                  }}
                />
              </div>
            )}
            {!p.locked && (
              <button
                type="button"
                className="rs-nb-kernel"
                title={[p.runtimeLabel || t("选择内核"), p.runtimePath]
                  .filter(Boolean)
                  .join("\n")}
                aria-label={t("文件运行环境")}
                onClick={p.pickKernel}
              >
                <Cpu />
                <span>{p.runtimeLabel || t("选择内核")}</span>
              </button>
            )}
          </div>,
          p.toolbarHost,
        )}
      <div
        className="rs-vscode-notebook"
        ref={list}
        tabIndex={cells.length ? -1 : 0}
        onKeyDownCapture={keys}
        onDragLeave={(e) => {
          if (
            dragging.current &&
            !e.currentTarget.contains(e.relatedTarget as Node)
          )
            setDrop(null);
        }}
        onCopy={(e) => clipboard(e, "copy")}
        onCut={(e) => clipboard(e, "cut")}
        onPaste={(e) => clipboard(e, "paste")}
      >
        {cells.map((c, i) => {
          const code = c.cell_type === "code",
            markdown = c.cell_type === "markdown",
            isEditing = editing === i;
          const indices = selected.includes(i) ? selected : [i];
          const key = c.id ? "id:" + c.id : "index:" + i;
          const candidate = p.previews?.[key];
          const sample = p.samples?.[key];
          const live =
            p.running && candidate?.source === asText(c.source)
              ? candidate
              : undefined;
          const outputs = live?.outputs ?? c.outputs;
          const count = live ? live.count : c.execution_count;
          const isRunning =
            p.running &&
            p.executing === (live?.index ?? i) &&
            (!p.previews || !!live);
          return (
            <NotebookRow
              key={c.id || i}
              index={i}
              count={cells.length}
              current={active === i || isEditing || isRunning}
            >
              {(near, ref, unseen) => (
                <>
                  {insertBar(i, near)}
                  <section
                    ref={ref}
                    className="rs-nb-cell rs-vs-cell"
                    tabIndex={active === i ? 0 : -1}
                    data-nb-index={i}
                    aria-label={t("单元 {n}", { n: i + 1 })}
                    data-selected={selected.includes(i) || undefined}
                    data-edit={isEditing || undefined}
                    data-running={isRunning || undefined}
                    onClick={(e) => {
                      if (
                        !(e.target as HTMLElement).closest(
                          "button,select,.cm-editor,a,.rs-nb-output",
                        )
                      )
                        choose(i, e);
                    }}
                    onContextMenu={(e) => {
                      if (
                        (e.target as HTMLElement).closest(
                          ".cm-editor,.rs-nb-output",
                        )
                      )
                        return;
                      e.preventDefault();
                      if (!selected.includes(i)) select(i);
                      const send = fileChatAction(desk, e.currentTarget, selectedText(e.currentTarget));
                      desk.setMenu({
                        origin: e.currentTarget,
                        x: e.clientX,
                        y: e.clientY,
                        editor: true,
                        actions: send ? [send, ...actions(i)] : actions(i),
                      });
                    }}
                    onDragOverCapture={(e) => cellDrop(e, i)}
                    onDropCapture={(e) => cellDrop(e, i)}
                  >
                    {unseen &&
                    code &&
                    !p.locked &&
                    !foldInput.has(i) &&
                    !foldOutput.has(i) &&
                    (!outputs?.length ||
                      outputs.every((o) => o.output_type === "stream")) ? (
                      // Keep real text and output in flow for search, selection and
                      // precise scrolling. Tab focus can arrive before the observer.
                      <div className="rs-nb-main rs-nb-unseen">
                        <div className="rs-nb-input">
                          <div
                            className="rs-cell-text"
                            tabIndex={0}
                            aria-label={t("单元内容") + " " + (i + 1)}
                            onFocus={() => select(i, true, true)}
                          >
                            {cellText(asText(c.source))}
                          </div>
                        </div>
                        {!!outputs?.length && (
                          <div className="rs-nb-output rs-vs-output">
                            {outputs.map((o, j) => (
                              <Output key={j} output={o} session={p.session} />
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        <div
                          className="rs-nb-rail"
                          draggable={!p.locked}
                          onDragStart={(e) => {
                            dragging.current = indices;
                            treeDragImage(
                              e,
                              t("单元 {n}", { n: i + 1 }),
                              indices.length,
                            );
                            e.dataTransfer.setData(
                              "text/plain",
                              indices
                                .map((n) => asText(cells[n].source))
                                .join("\n"),
                            );
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          onDragEnd={() => {
                            dragging.current = null;
                            setDrop(null);
                          }}
                        >
                          {code && !p.locked && (
                            <div className="rs-nb-cell-run">
                              {near && (
                                <>
                                  <Tool
                                    label="运行单元"
                                    icon={<Play />}
                                    disabled={busy}
                                    action={() => {
                                      select(i);
                                      if (p.canRun)
                                        void p.run({ mode: "cell", index: i });
                                      else p.pickKernel();
                                    }}
                                  />
                                  <Tool
                                    label="中断单元"
                                    icon={<Square />}
                                    disabled={!isRunning || p.sending}
                                    action={() =>
                                      p.control("interrupt", live?.index ?? i)
                                    }
                                  />
                                </>
                              )}
                            </div>
                          )}
                          {code && (
                            <small title={t("执行顺序")}>
                              [{isRunning ? "*" : (count ?? " ")}]
                            </small>
                          )}
                          {!p.locked && (
                            <span className="rs-nb-grip" aria-hidden="true">
                              {near && <GripVertical size={13} />}
                            </span>
                          )}
                        </div>
                        <div className="rs-nb-main">
                          {near && (
                            <div
                              className="rs-nb-cell-actions"
                              role="toolbar"
                              aria-label={t("单元操作")}
                            >
                              {markdown && !p.locked && (
                                <Tool
                                  label={
                                    isEditing
                                      ? "渲染 Markdown"
                                      : "编辑 Markdown"
                                  }
                                  icon={isEditing ? <Check /> : <span>M↓</span>}
                                  action={() => select(i, !isEditing, true)}
                                />
                              )}
                              <Tool
                                label="上移单元"
                                icon={<ArrowUp />}
                                disabled={
                                  p.locked || Math.min(...indices) === 0
                                }
                                action={() =>
                                  move(indices, Math.min(...indices) - 1)
                                }
                              />
                              <Tool
                                label="下移单元"
                                icon={<ArrowDown />}
                                disabled={
                                  p.locked ||
                                  Math.max(...indices) >= cells.length - 1
                                }
                                action={() =>
                                  move(indices, Math.max(...indices) + 2)
                                }
                              />
                              <Tool
                                label="删除单元"
                                icon={<Trash2 />}
                                disabled={p.locked}
                                action={() => remove(indices)}
                              />
                              <Tool
                                label="更多单元操作"
                                icon={<Ellipsis />}
                                action={(e) =>
                                  menu(e.currentTarget, actions(i))
                                }
                              />
                            </div>
                          )}
                          {markdown && !isEditing ? (
                            <div
                              className="rs-nb-markdown"
                              onDoubleClick={() => {
                                if (!p.locked) select(i, true, true);
                              }}
                            >
                              {asText(c.source) ? (
                                <Answer
                                  run={{ answer: asText(c.source) }}
                                  open={() => {}}
                                  imageSource={(s) =>
                                    s.startsWith("attachment:")
                                      ? notebookImage(
                                          c.attachments?.[s.slice(11)],
                                        )
                                      : p.imageSource(s)
                                  }
                                />
                              ) : (
                                <span>{t("双击编辑 Markdown")}</span>
                              )}
                            </div>
                          ) : (
                            <div className="rs-nb-input">
                              {near && code && (
                                <button
                                  type="button"
                                  className="rs-nb-fold"
                                  aria-label={t(
                                    foldInput.has(i) ? "展开输入" : "折叠输入",
                                  )}
                                  onClick={() => toggle(setFoldInput, i)}
                                >
                                  {foldInput.has(i) ? (
                                    <ChevronRight />
                                  ) : (
                                    <ChevronDown />
                                  )}
                                </button>
                              )}
                              {foldInput.has(i) ? (
                                <button
                                  type="button"
                                  className="rs-nb-summary"
                                  onClick={() => toggle(setFoldInput, i)}
                                >
                                  {asText(c.source).split("\n")[0] || "…"} …
                                </button>
                              ) : (
                                <CellCodeEditor
                                  nearby={near}
                                  count={cells.length}
                                  index={i}
                                  current={active === i || isEditing}
                                  compact
                                  lineNumbers={
                                    lineNumbers !== lineOverrides.has(i)
                                  }
                                  locked={p.locked}
                                  value={asText(c.source)}
                                  language={code ? lang : c.cell_type}
                                  contextActions={(view) =>
                                    editorActions(i, view)
                                  }
                                  label={t("单元内容") + " " + (i + 1)}
                                  onActive={(view) => {
                                    if (editing !== i || active !== i) {
                                      select(i, true);
                                      anchor.current = i;
                                    }
                                    p.onCell(i, view);
                                  }}
                                  onReady={(view) => {
                                    if (
                                      pendingFocus.current?.edit &&
                                      pendingFocus.current.index === i
                                    ) {
                                      view.focus();
                                      pendingFocus.current = null;
                                    }
                                  }}
                                  onChange={(text) => updateSource(i, text)}
                                  onSelection={p.onSelection}
                                />
                              )}
                              <div className="rs-nb-cell-status">
                                {near && (
                                  <>
                                    {isRunning ? (
                                      <LoaderCircle size={12} />
                                    ) : code && count != null ? (
                                      outputs?.some(
                                        (o) => o.output_type === "error",
                                      ) ? (
                                        <CircleAlert size={12} />
                                      ) : (
                                        <Check size={12} />
                                      )
                                    ) : null}
                                    {code &&
                                      !isRunning &&
                                      (count != null || !!outputs?.length) && (
                                        <CellUsage
                                          usage={
                                            live
                                              ? live.resources
                                              : sample?.source ===
                                                    asText(c.source) &&
                                                  count === sample?.count
                                                ? sample?.resources
                                                : undefined
                                          }
                                        />
                                      )}
                                    <button
                                      type="button"
                                      disabled={p.locked}
                                      onClick={(e) =>
                                        menu(
                                          e.currentTarget,
                                          (
                                            [
                                              "code",
                                              "markdown",
                                              "raw",
                                            ] as Kind[]
                                          ).map((kind) => ({
                                            label: t(
                                              kind === "code"
                                                ? "代码"
                                                : kind === "raw"
                                                  ? "原始文本"
                                                  : "Markdown",
                                            ),
                                            run: () => convert(kind, [i]),
                                          })),
                                        )
                                      }
                                    >
                                      {code
                                        ? lang.toLowerCase() === "python"
                                          ? "Python"
                                          : lang
                                        : markdown
                                          ? "Markdown"
                                          : t("原始文本")}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          )}
                          {code && !!outputs?.length && (
                            <div className="rs-nb-output rs-vs-output">
                              {near && (
                                <button
                                  type="button"
                                  className="rs-nb-fold"
                                  aria-label={t(
                                    foldOutput.has(i) ? "展开输出" : "折叠输出",
                                  )}
                                  onClick={() => toggle(setFoldOutput, i)}
                                >
                                  {foldOutput.has(i) ? (
                                    <ChevronRight />
                                  ) : (
                                    <ChevronDown />
                                  )}
                                </button>
                              )}
                              {foldOutput.has(i) ? (
                                <button
                                  type="button"
                                  className="rs-nb-summary"
                                  onClick={() => toggle(setFoldOutput, i)}
                                >
                                  {t("输出")} …
                                </button>
                              ) : (
                                outputs.map((o, j) => (
                                  <Output
                                    key={j}
                                    output={o}
                                    session={p.session}
                                  />
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </section>
                </>
              )}
            </NotebookRow>
          );
        })}
        {insertBar(cells.length)}
      </div>
    </>
  );
}
