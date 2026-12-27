import { canStartDrag } from "./primaryDrag";
import { visiblePoll } from "./visiblePoll";
import { FileMarkdown, relativeFile } from "./FileMarkdown";
import { MarkdownViewport } from "./markdownViewport";
import { FileImage } from "./FileImage";
import { isImageFile, isTableFile, isMarkdownFile } from "./fileTypes";
import { projectPaperKey, useReaderPosition } from "./readerPosition";
import { onDemand } from "./onDemand";
import { shareActions } from "./FileShare";
import { useSourceSelection } from "./useSourceSelection";
import { useRuntimeSurface } from "./runtimeScreen";
import { usePaneSurface } from "./liveContext";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen,
  Bug,
  Workflow,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Ellipsis,
  Eye,
  File,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  Link2,
  ListVideo,
  Pencil,
  Play,
  Plus,
  Power,
  RotateCw,
  Save,
  Search,
  Square,
  Terminal,
  Unplug,
  X,
} from "lucide-react";
import Answer from "./Answer";
import NotebookOutput from "./ResearchNotebookOutput";
import type { EditorView } from "@uiw/react-codemirror";
import { runtimeCatalog } from "./ResearchEnvironments";
const ResearchCodeEditor = onDemand(() => import("./ResearchCodeEditor"));
const ResearchNotebook = onDemand(() => import("./ResearchNotebook"));
import { api, Button, Busy, L, Modal, Row, stamp } from "./shared";
import { localeTag, t } from "./locale";
import { atButton, Nearby } from "./Nearby";
import { tr, outputPdfName } from "./writingUtils";
import {
  languageNames,
  runtimeFamily,
  sourceLanguage,
} from "./researchLanguages";
import { kernelEnvironment, runtimeTitle } from "./researchKernels";
import { sourceCells, wolframPackage, type SourceCell } from "./researchCells";
import {
  readNotebook,
  cellRangeActions,
  lineRangeActions,
  sourceSpans,
  withNotebookOutputs,
  useResearchExecution,
  type RunTarget,
} from "./researchExecution";
const ResearchCellView = onDemand(() => import("./ResearchCellView"));
import { draftKey, isRunSnapshot } from "./researchExplorerPaths";
import { useDesk, type EntryAction } from "./workspaceUI";
import { FolderNameHint } from "./FolderNameHint";
import type { NativeResult } from "./ResearchCellView";
import "./research-editors.css";

const documentChanges = new EventTarget();
import { VariableBrowser } from "./ResearchKernelTools";
import { PaneClose, SmallAction } from "./ResearchDesk";
import ResearchToolbarSelect, { RuntimeLabel } from "./ResearchToolbarSelect";
import FileTable from "./FileTable";
import { FilePreview } from "./FilePreview";
import { FilePdf } from "./FilePdf";
import { projectFileRoute, projectMediaUrl } from "./useTabRead";

const ResearchTerminal = onDemand(() => import("./ResearchTerminal"));

function openDocument(
  result: Row,
  key: string,
  locked: boolean,
  storage: Pick<Storage, "getItem">,
) {
  let body = result.text || "";
  let error = "";
  try {
    const draft = !locked && JSON.parse(storage.getItem(key) || "null");
    if (draft) {
      body = draft.text;
      if (draft.base !== result.revision) {
        error = t(
          "磁盘文件已有更改。本地草稿已保留，可复制草稿或重新载入磁盘版本。",
        );
        result = { ...result, revision: draft.base };
      }
    }
  } catch {}
  return {
    file: result,
    body,
    error,
    preview: locked && isMarkdownFile(result.type),
  };
}

export function ResearchDocument({
  linkPage,
  initial,
  remote,
  onRemoteEdit,
  onPdfOpened,
  read = api,
  debugFile,
  path,
  prefix,
  project,
  configureRuntime,
  runtimeRevision,
  activePane,
  library,
  folderKey,
  legacyDraft,
  readonly,
  openFile,
  onTexOutput,
  onError,
  reload,
  visitRun,
  insert,
  consumeInsert,
  revealInTree,
  onSelection,
  closePane,
}: any) {
  const storage = remote?.storage ?? localStorage;
  const key = draftKey(
    { library, prefix, folderKey, legacy: legacyDraft },
    path,
  );
  const isSnapshot = isRunSnapshot(path),
    locked = readonly || isSnapshot;
  const route = projectFileRoute(prefix, path, folderKey);
  // The pane is keyed by folder and path. When its read is complete, mount
  // the real editor immediately, including any local draft and conflict.
  const input = initial ?? read.peek?.(route);
  const opening = useMemo(
    () => (input ? openDocument(input, key, locked, storage) : null),
    [input, key, locked],
  );
  const [sourceFile, F] = useState<Row | null>(opening?.file ?? null),
    [draft, D] = useState<string>(opening?.body ?? ""),
    [error, E] = useState(opening?.error ?? ""),
    [preview, V] = useState<boolean>(!!opening?.preview),
    [cell, C] = useState(""),
    [language, G] = useState("python");
  // Match remote editor aliases without changing the on-disk name or treating binary .wf as code.
  const file = React.useMemo(
    () =>
      sourceFile?.type !== ".md" && isMarkdownFile(sourceFile?.type)
        ? { ...sourceFile, type: ".md" }
        : sourceFile?.type === ".wf" && sourceFile.text != null
          ? { ...sourceFile, type: ".wl" }
          : sourceFile,
    [sourceFile],
  );
  const [toolHost, setToolHost] = useState<HTMLDivElement | null>(null);
  const [fileMenu, setFileMenu] = useState<ReturnType<typeof atButton> | null>(
    null,
  );
  const [cellIndex, setCellIndex] = useState<number | null>(null);
  const [closingKernel, setClosingKernel] = useState("");
  const [nativeResults, setNativeResults] = useState<
    Record<number, NativeResult>
  >({});
  const [pdfPreview, setPdfPreview] = useState(false);
  const [cursor, setCursor] = useState<{ line: number; column: number } | null>(
    null,
  );
  const activeEditor = useRef<{
    index: number | null;
    view: EditorView;
  } | null>(null);
  const desk = useDesk();
  const mediaSource = React.useCallback(
    (name: string) => {
      const relative = relativeFile(path, name);
      if (!relative) return;
      if (remote) return remote.media(relative);
      return "/api/v1/" + prefix + "/media?path=" + encodeURIComponent(relative);
    },
    [path, prefix, remote],
  );
  const pendingCatalog = useRef<Promise<Row | undefined> | null>(null);
  const [environments, H] = useState<Row>({}),
    [source, setSource] = useState(false),
    [reloadFile, R] = useState(0);
  const [discard, confirmDiscard] = useState(false);
  const textRef = useRef<EditorView>(null);
  const viewport = useMemo(() => new MarkdownViewport(), [key]);
  const proseSelection = useRef<{anchor: number; head: number}>(null);
  const currentDraft = useRef(draft);
  useEffect(() => {
    function receive(event: Event) {
      const { body, saved, reload } = (event as CustomEvent).detail;
      if (reload) {
        R((n) => n + 1);
        return;
      }
      currentDraft.current = body;
      D(body);
      if (saved) {
        F(saved);
        E("");
      }
    }
    documentChanges.addEventListener(key, receive);
    return () => documentChanges.removeEventListener(key, receive);
  }, [key]);
  React.useLayoutEffect(() => {
    if (opening && !reloadFile) {
      if (!initial) read.consume?.(route);
      else if (initial.type === ".pdf") onPdfOpened?.();
      return;
    }
    let live = true;
    E("");
    function receive(result: Row) {
      if (!live) return;
      const { file, body, error, preview } = openDocument(
        result,
        key,
        locked,
        storage,
      );
      F(file);
      currentDraft.current = body;
      D(body);
      E(error);
      if (preview) V(true);
    }
    (remote ? remote.read(path) : (reloadFile ? api : read)(route))
      .then(receive)
      .catch((e) => {
        if (live) E(e.message);
      });
    return () => {
      live = false;
    };
  }, [prefix, path, key, reloadFile]);
  const cells = useMemo(
    () => (file?.type === ".ipynb" ? [] : sourceCells(draft, file?.type || "")),
    [draft, file?.type],
  );
  const spans = useMemo(() => sourceSpans(cells, draft), [cells, draft]);
  const blocks =
    file?.type === ".md"
      ? cells.filter(
          (c) => c.id && c.kind === "代码" && sourceLanguage(c.language),
        )
      : [];
  const selected = blocks.find((c) => c.id === cell) || blocks[0];
  const notebook = file?.type === ".ipynb";
  // Share the parsed book with both the toolbar and the editor. Reuse the
  // editor's immutable cells so large outputs aren't copied on each keystroke.
  const localBook = useRef<{
    text: string;
    book: ReturnType<typeof readNotebook>;
  } | null>(null);
  const book = useMemo(
    () =>
      !notebook
        ? null
        : localBook.current?.text === draft
          ? localBook.current.book
          : readNotebook(draft),
    [notebook, draft],
  );
  React.useLayoutEffect(() => {
    localBook.current = null;
  }, [draft, notebook]);
  // Kernel choice follows the saved metadata. Reuse the editor's parse on
  // open/save, including outputs which may contain large embedded images.
  const embedded = useMemo(() => {
    if (file?.type !== ".ipynb") return "";
    try {
      const saved = book && draft === file.text ? book : JSON.parse(file.text);
      return saved.metadata?.kernelspec?.name || "";
    } catch {
      return "";
    }
  }, [file?.type, file?.text]);
  const cellFamily = (c?: SourceCell) =>
    c?.kind === "代码" ? sourceLanguage(c.language) : undefined;
  const codeIndex =
    cellIndex ??
    (file?.type === ".md" && selected
      ? cells.indexOf(selected)
      : cells.findIndex((c) => !!cellFamily(c)));
  const isPackage = wolframPackage(file?.type);
  const tabular = isTableFile(file?.type);
  const cellBased =
    isPackage || [".md", ".rmd", ".qmd", ".nb", ".cnb"].includes(file?.type);
  const pluto = file?.type === ".jl" && /^# ╔═╡/m.test(draft);
  const markedScript = !!cells.length && !cellBased && !pluto;
  const structured = !!cells.length && (markedScript ? source : !source);
  const proseFile = [".md", ".rmd", ".qmd"].includes(file?.type);
  function switchView(reading: boolean, code = source) {
    if (proseFile && (preview !== reading || source !== code)) {
      const editor = !preview && !structured ? textRef.current : null;
      viewport.capture(editor);
      if (editor) {
        const { anchor, head } = editor.state.selection.main;
        proseSelection.current = { anchor, head };
      }
      V(reading);
    }
    setSource(code);
  }
  const fallbackFamily =
    cells[codeIndex]?.kind !== "代码" &&
    (cellFamily(cells.find((c) => cellFamily(c))) ||
      (file?.type === ".md" && !preview ? language : undefined));
  const family = cellBased
    ? cellFamily(cells[codeIndex]) ||
      {
        ".nb": "wolfram",
        ".wl": "wolfram",
        ".wls": "wolfram",
        ".cnb": "cadabra",
      }[file.type] ||
      fallbackFamily ||
      undefined
    : runtimeFamily(file?.type);
  const available = remote ? remote.catalog(path) : environments;
  const engine = available.effective?.[family];
  const partial = (f?: string) =>
    Boolean(f && !["c", "cpp", "fortran", "latex", "form"].includes(f));
  useEffect(() => {
    if (remote || !file || isSnapshot || !family) return;
    const controller = new AbortController();
    const pending = runtimeCatalog(
      { project, folder_key: folderKey, path, kernel: embedded },
      controller.signal,
      family,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        H(data);
        return data;
      })
      .catch((e) => {
        if (!controller.signal.aborted) E(e.message);
      });
    pendingCatalog.current = pending;
    return () => {
      controller.abort();
      pendingCatalog.current = null;
    };
  }, [
    project,
    folderKey,
    path,
    file?.type,
    embedded,
    runtimeRevision,
    family,
    isSnapshot,
  ]);
  function edit(body: string) {
    if (!file || locked || currentDraft.current === body) return;
    documentChanges.dispatchEvent(new CustomEvent(key, { detail: { body } }));
    onRemoteEdit?.(path);
    try {
      if (body === file.text) storage.removeItem(key);
      else
        storage.setItem(
          key,
          JSON.stringify({ base: file.revision, text: body }),
        );
    } catch {
      E(t("草稿超过浏览器存储空间，请保存到课题文件。"));
    }
  }
  const consumed = useRef(0);
  useEffect(() => {
    if (!insert || !file || consumed.current === insert.nonce || locked) return;
    consumed.current = insert.nonce;
    edit(draft + insert.value);
    V(false);
    consumeInsert();
  }, [insert, file, locked]);
  const dirty = file && typeof file.text === "string" && draft !== file.text;
  usePaneSurface(
    folderKey,
    path,
    dirty && !isSnapshot ? draft : undefined,
    cellIndex ?? (notebook ? 0 : null),
    cursor,
  );
  async function syncDisk() {
    const fresh = remote
      ? await remote.read(path)
      : await api(prefix + "/file?path=" + encodeURIComponent(path));
    if (!file || fresh.stamp === file.stamp) return;
    if (
      remote &&
      currentDraft.current !== file.text &&
      fresh.revision !== file.revision &&
      !withNotebookOutputs(file.text, file.text, fresh.text)
    ) {
      E(t("磁盘文件已有更改。本地草稿已保留，可复制草稿或重新载入磁盘版本。"));
      return;
    }
    const local = currentDraft.current;
    let body = fresh.text || "";
    if (local !== file.text) {
      const merged =
        notebook && withNotebookOutputs(file.text, local, fresh.text);
      if (!merged) {
        E(
          t("磁盘文件已有更改。本地草稿已保留，可复制草稿或重新载入磁盘版本。"),
        );
        return;
      }
      body = merged;
    }
    if (body !== fresh.text)
      storage.setItem(
        key,
        JSON.stringify({ base: fresh.revision, text: body }),
      );
    else storage.removeItem(key);
    documentChanges.dispatchEvent(
      new CustomEvent(key, { detail: { body, saved: fresh } }),
    );
  }
  useEffect(() => {
    if (remote || !file?.stamp || isSnapshot) return;
    let live = true;
    const check = async () => {
      try {
        const disk = await api(
          prefix + "/file?metadata=true&path=" + encodeURIComponent(path),
        );
        if (!live || disk.stamp === file.stamp) return;
        if (notebook) await syncDisk();
        else if (dirty)
          E(
            t(
              "磁盘文件已有更改。本地草稿已保留，可复制草稿或重新载入磁盘版本。",
            ),
          );
        else R((n) => n + 1);
      } catch (e) {
        if (live) E(e.message);
      }
    };
    const stop = visiblePoll(check, 5000, { focus: true });
    return () => {
      live = false;
      stop();
    };
  }, [file?.stamp, prefix, path, dirty, isSnapshot]);
  async function save() {
    if (!dirty) return file?.revision || false;
    try {
      const result = remote
        ? await remote.save(file, draft)
        : await api(prefix + "/file", "PUT", {
            path,
            text: draft,
            revision: file.revision,
            folder_key: folderKey,
          });
      // An edit in either pane may have landed while the save was in flight.
      let body = currentDraft.current;
      const pending = JSON.parse(storage.getItem(key) || "null");
      if (pending?.base === file.revision) body = pending.text;
      if (body === result.text) storage.removeItem(key);
      else
        storage.setItem(
          key,
          JSON.stringify({ base: result.revision, text: body }),
        );
      documentChanges.dispatchEvent(
        new CustomEvent(key, { detail: { body, saved: result } }),
      );
      reload();
      return result.revision;
    } catch (e) {
      E(e.message);
      return false;
    }
  }
  const execution = useResearchExecution({
    prefix,
    remote,
    path,
    folderKey,
    enabled: !!file && !locked && !!(family || cellBased || proseFile),
    save,
    getDraft: () => currentDraft.current,
    showRun: visitRun,
    reload,
    fail: E,
    finish: async (job) => {
      if (notebook) {
        if (!remote || job.cell_usage) await syncDisk();
        return;
      }
      if (!cells.length || (!Number.isInteger(job.cell_index) && !job.block_batch)) return;
      const record = remote
        ? job
        : await api(prefix + "/runs/" + job.id + "?cell_output=true");
      const mapping = record.execution?.blocks;
      if (mapping && !record.cell_outputs) return;
      const executed = new Set(record.executed_blocks);
      const updates: Record<number, NativeResult> = {};
      for (const {index, block_hash, snapshot} of mapping || [
        {index: job.cell_index, block_hash: record.execution?.block_hash},
      ]) {
        const c = cells[index];
        if (!c || !block_hash || (mapping && !executed.has(snapshot))) continue;
        const raw = draft.slice(c.from, c.to).replace(/\r\n?/g, "\n");
        const digest = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))),
          (n) => n.toString(16).padStart(2, "0"),
        ).join("");
        if (digest === block_hash) {
          updates[index] = {source: c.value, job: mapping ? {
            cell_outputs: [record.cell_outputs[snapshot]],
            cell_counts: [record.cell_counts[snapshot]],
            kernel_session: record.kernel_session,
            resources: record.block_usage?.[snapshot],
          } : record};
        }
      }
      if (Object.keys(updates).length) setNativeResults(old => ({...old, ...updates}));
    },
  });
  useEffect(() => {
    if (
      file?.type !== ".tex" ||
      !execution.preview_pdf ||
      execution.job?.status !== "succeeded" ||
      execution.requestedJob.current !== execution.job.id
    )
      return;
    execution.requestedJob.current = "";
    onTexOutput(path, execution.preview_pdf);
  }, [
    path,
    file?.type,
    execution.preview_pdf,
    execution.job?.id,
    execution.job?.status,
    onTexOutput,
  ]);
  useRuntimeSurface(
    activePane && !remote && !isSnapshot,
    project,
    path,
    family,
    environments,
    embedded,
    execution.kernel,
  );
  function focusCell(index: number, view?: EditorView) {
    setCellIndex(index);
    if (cells[index]?.id) C(cells[index].id);
    if (view) activeEditor.current = { index, view };
  }
  function target(
    mode: RunTarget["mode"],
    index = cellIndex,
  ): RunTarget | null {
    if (
      locked ||
      (preview && !(mode === "cell" && selected)) ||
      (source && cellBased && !proseFile && !isPackage) ||
      (source && notebook)
    )
      return null;
    const editor = activeEditor.current;
    const view = editor?.view?.dom.isConnected ? editor.view : null;
    const cell = index != null ? cells[index] : null;
    const sourceChunk =
      proseFile && !structured && !!cell && editor?.index == null;
    const inCell =
      index != null &&
      (notebook || (!!cell && (structured || mode === "cell" || sourceChunk)));
    if (notebook && book?.cells[index]?.cell_type !== "code") return null;
    const blockFamily = cellFamily(cell);
    if (
      inCell &&
      !notebook &&
      (!blockFamily || (mode !== "cell" && !partial(blockFamily)))
    )
      return null;
    if (!notebook && !inCell && (!partial(family) || (cellBased && !isPackage)))
      return null;
    const picked: RunTarget = { mode };
    if (inCell) {
      picked.index = index;
      if (remote && !notebook) picked.decoded = cell.value;
      if (!notebook)
        picked.block = { from: spans[index].from, to: spans[index].to, language: blockFamily };
    }
    if (mode === "cell") return inCell ? picked : null;
    if (!view || (inCell && !sourceChunk && editor.index !== index))
      return null;
    const sel = view.state.selection.main;
    const line = view.state.doc.lineAt(sel.head);
    if (mode === "selection" && sel.empty) return null;
    const range = mode === "selection" ? sel : line;
    const offset = sourceChunk ? picked.block.from : 0;
    if (sourceChunk && (range.from < offset || range.to > picked.block.to))
      return null;
    return view.state.sliceDoc(range.from, range.to).trim()
      ? {
          ...picked,
          range: { from: range.from - offset, to: range.to - offset },
        }
      : null;
  }
  function dispatchRun(picked: RunTarget | null) {
    if (execution.sending || execution.running) return Promise.resolve(false);
    const block = picked?.block ?? picked?.blocks?.[0];
    const runtime = block ? available.effective?.[block.language] : engine;
    // A shortcut may arrive before the initial kernel lookup. Use the
    // same execution gate, file and draft as an ordinary run.
    const pending = pendingCatalog.current;
    if (notebook && picked && (pending || !runtime?.available)) {
      return execution.run(picked, async () => {
        const catalog = pending ? await pending : available;
        if (pending !== pendingCatalog.current || !catalog) return;
        const kernel = catalog.effective?.[family];
        if (kernel?.available) return kernel;
        configureRuntime({ family: "jupyter", path, kernel: embedded });
      });
    }
    return execution.run(picked, runtime, structured && !preview);
  }
  function runCell(index: number) {
    const picked = target("cell", index);
    if (picked) dispatchRun(picked);
  }
  function primaryRun() {
    if (notebook) return dispatchRun({ mode: "all" });
    if (isPackage && source) return dispatchRun(null);
    if (file?.type === ".tex") setPdfPreview(true);
    if (cellBased) {
      if (file.type === ".md" && selected && preview)
        return runCell(cells.indexOf(selected));
      return runCell(codeIndex);
    }
    dispatchRun(null);
  }
  const kernelAction = execution.kernel?.owned ? "关闭内核" : "断开内核连接";
  const askToCloseKernel = () => setClosingKernel(execution.kernel?.id || "");
  const cancelShutdown = () => setClosingKernel("");
  function shutdown() {
    if (!closingKernel || execution.kernel?.id !== closingKernel) return;
    cancelShutdown();
    void execution.control("shutdown", engine?.id);
  }
  function runMenu(button: HTMLElement, index = codeIndex, notebookRanges?: EntryAction[]) {
    const rect = button.getBoundingClientRect();
    const view = textRef.current;
    if (!notebook && !structured && view?.dom.isConnected && !preview && cells.length) {
      const at = cellAt(view);
      if (at >= 0) index = at;
    }
    const actions = [];
    const busy = execution.running || execution.sending || !engine?.available;
    for (const [mode, label] of [
      ["cell", "运行当前单元"],
      ["selection", "运行选区"],
      ["line", "运行当前行"],
    ] as const) {
      if (mode === "cell" ? !(notebook || cells.length) : !partial(family))
        continue;
      const picked = target(mode, index >= 0 ? index : null);
      actions.push({
        label: t(label),
        disabled: busy || !picked,
        run: () => dispatchRun(picked),
      });
    }
    actions.push(...(notebookRanges ?? rangeRuns(index, view)));
    if (isPackage)
      actions.push({
        label: t("运行整个文件"),
        disabled: busy,
        run: () => dispatchRun(null),
      });
    if (notebook)
      actions.push({
        label: t("运行全部单元"),
        disabled: busy || !book?.cells.some((c) => c.cell_type === "code"),
        run: primaryRun,
      });
    if (execution.kernel) {
      if (execution.kernel.owned)
        actions.push({
          label: t("重启内核"),
          disabled: execution.sending,
          run: () =>
            execution.control("restart", engine?.id, undefined, family),
        });
      actions.push({
        label: t(kernelAction),
        disabled: execution.sending,
        run: askToCloseKernel,
      });
    }
    if (execution.job)
      actions.push({
        label: t("查看运行输出"),
        run: () => visitRun(execution.job.id),
      });
    if (actions.length)
      desk.setMenu({ origin: button, x: rect.left, y: rect.bottom, actions });
  }
  function addCell() {
    const id = "cell-" + crypto.randomUUID().slice(0, 8);
    const editor =
      !preview && (!cells.length || source) ? textRef.current : null;
    const pos =
      editor?.state.selection.main.head ??
      (structured && cells[cellIndex] ? cells[cellIndex].to : draft.length);
    const fencedLang =
      file.type === ".md" ? language + " {#" + id + "}" : "{" + language + "}";
    // Insert after the whole fenced block in visual mode, including its closing fence.
    const offset =
      !editor && structured && cells[cellIndex]?.kind === "代码"
        ? pos +
          (/^[\x60~]{3,}[ \t]*\r?(?:\n|$)/.exec(draft.slice(pos))?.[0].length ||
            0)
        : pos;
    const snippet = "\n\n```" + fencedLang + "\n\n```\n";
    edit(draft.slice(0, offset) + snippet + draft.slice(offset));
    C(id);
    V(false);
    requestAnimationFrame(() => {
      const el = editor;
      if (el?.dom.isConnected) {
        el.focus();
        const cursor = pos + snippet.indexOf("\n\n```", 4) + 1;
        el.dispatch({
          selection: { anchor: Math.min(cursor, el.state.doc.length) },
          scrollIntoView: true,
        });
      }
    });
  }
  const image =
    file && isImageFile(file.type);
  const url = remote
    ? remote.media(path)
    : projectMediaUrl(prefix, path, folderKey, file);
  const session =
    !locked && execution.kernel?.id
      ? {
          prefix,
          path,
          folder_key: folderKey,
          session: execution.kernel.id,
          inspect: remote?.inspect(path, execution.kernel.id),
        }
      : undefined;
  const compiled = ["c", "cpp", "fortran"].includes(family);
  const busy = execution.running || execution.sending;
  async function debugAtCursor() {
    const view = activeEditor.current?.view;
    const line = view?.dom.isConnected
      ? view.state.doc.lineAt(view.state.selection.main.head).number
      : 0;
    const revision = await save();
    if (revision && draft === currentDraft.current) debugFile(revision, line);
  }
  function cellAt(view: EditorView) {
    const pos = view.state.selection.main.head;
    return spans.findIndex(span => pos >= span.from && pos <= span.to);
  }
  function rangeRuns(index: number | null, view?: EditorView): EntryAction[] {
    if (locked || notebook || preview) return [];
    if (((!cells.length && !cellBased) || (isPackage && source)) && partial(family) && view?.dom.isConnected) {
      return lineRangeActions(view, busy, picked => {
        if (!engine?.available) configureRuntime({family, path});
        else void dispatchRun(picked);
      });
    }
    if (index == null || index < 0 || !target("cell", index)) return [];
    const lang = cellFamily(cells[index]);
    if (!partial(lang)) return [];
    const code: number[] = [];
    let mixed = false;
    cells.forEach((c, i) => {
      const candidate = cellFamily(c);
      if (!candidate || !c.value.trim()) return;
      if (candidate === lang) code.push(i);
      else mixed = true;
    });
    return cellRangeActions(index, code, busy, indices => {
      if (!available.effective?.[lang]?.available) return configureRuntime({family: lang, path});
      if (indices.length === 1) return runCell(indices[0]);
      const blocks = indices.map(i => {
        const c = cells[i];
        const {from, to} = spans[i];
        const decoded = remote && [".nb", ".cnb"].includes(file.type) ? c.value : undefined;
        return {index: i, from, to, language: lang, decoded};
      });
      void dispatchRun({mode: "blocks", blocks});
    }, mixed ? " · " + lang : "");
  }
  function editorRuns(view: EditorView, index: number | null): EntryAction[] {
    if (locked) return [];
    const actions: EntryAction[] = [];
    const block = index != null && cellFamily(cells[index]);
    const runnable =
      block || (!structured && (!cellBased || isPackage) ? family : undefined);
    const runtime = runnable && available.effective?.[runnable];
    const run = (picked: RunTarget | null) => {
      if (!runtime?.available) configureRuntime({ family: runnable, path });
      else void dispatchRun(picked);
    };
    if (
      runnable &&
      partial(runnable) &&
      !/^\s*BoxData\[/.test(cells[index]?.value || "")
    ) {
      const mode = view.state.selection.main.empty ? "line" : "selection";
      const picked = target(mode, index);
      if (picked)
        actions.push({
          label: t(mode === "line" ? "运行当前行" : "运行选区"),
          disabled: busy,
          run: () => run(picked),
        });
    }
    if (block) {
      const picked = target("cell", index);
      if (picked) {
        actions.push({
          label: t("运行当前单元"),
          disabled: busy,
          run: () => run(picked),
        });
        if (pluto && !remote)
          actions.push({
            label: t("运行关联单元（包含依赖和下游）"),
            disabled: busy,
            run: () => run({ ...picked, linked: true }),
          });
      }
    }
    actions.push(...rangeRuns(index, view));
    if (!structured && family && (!cellBased || isPackage)) {
      actions.push({
        label: t(
          compiled
            ? "构建并运行"
            : file.type === ".tex"
              ? "排版"
              : "运行整个文件",
        ),
        disabled: busy,
        run: () =>
          engine?.available
            ? void primaryRun()
            : configureRuntime({ family, path }),
      });
      if (compiled && !remote)
        actions.push({
          label: t("调试至光标行"),
          disabled: busy || !engine?.available,
          run: debugAtCursor,
        });
    }
    if (execution.running)
      actions.push({
        label: t("中断运行"),
        disabled: execution.sending,
        run: () => execution.control("interrupt"),
      });
    if (proseFile) {
      actions.push({ label: t("预览笔记"), run: () => switchView(true) });
      if (!block)
        actions.push({
          label:
            tr("Insert code cell", "插入计算单元") +
            " · " +
            (languageNames[language] || language),
          run: addCell,
        });
      if (file.type !== ".md")
        for (const format of ["html", "pdf"] as const)
          actions.push({
            label: t("生成文档") + " · " + format.toUpperCase(),
            disabled: busy,
            run: () => execution.run(null, undefined, false, format),
          });
    }
    if (tabular)
      actions.push({ label: t("表格预览"), run: () => setSource(false) });
    if (file.type === ".tex")
      actions.push({
        label: pdfPreview ? t("关闭预览") : outputPdfName(path),
        run: () => setPdfPreview(!pdfPreview),
      });
    if (runnable && !isSnapshot)
      actions.push({
        label: t("文件运行环境"),
        run: () => configureRuntime({ family: runnable, path }),
      });
    return actions;
  }
  const notebookTools = notebook && book && !source && !locked;
  const filePath = file && (
    <nav
      className="rs-file-path rs-breadcrumbs"
      aria-label={t("文件路径")}
      title={file.location}
    >
      <button
        type="button"
        aria-label={t("定位课题根目录")}
        onClick={() => revealInTree("", true)}
      >
        <Folder size={13} />
      </button>
      {path.split("/").map((part: string, index: number, parts: string[]) => {
        const rel = parts.slice(0, index + 1).join("/");
        return (
          <React.Fragment key={rel}>
            <ChevronRight size={10} />
            <button
              type="button"
              title={
                file.location.slice(0, file.location.length - path.length) + rel
              }
              onClick={() => revealInTree(rel, index < parts.length - 1)}
            >
              {part}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );
  const fileTools = file && (
    <>
      {proseFile && !locked && !preview && (
        <div className="rs-cell-tools">
          <Code2 size={13} />
          <ResearchToolbarSelect
            label={t("计算单元语言")}
            value={language}
            options={Object.entries(languageNames).map(([value, label]) => ({
              value,
              label,
            }))}
            onChange={G}
          />
          <button onClick={addCell}>
            <Plus size={12} />
            {t("计算单元")}
          </button>
          {blocks.length > 0 && (
            <ResearchToolbarSelect
              label={t("要运行的单元")}
              value={selected.id}
              options={blocks.map((b) => ({ value: b.id, label: b.id }))}
              onChange={(id) => {
                C(id);
                setCellIndex(cells.findIndex((c) => c.id === id));
              }}
            />
          )}
        </div>
      )}
      {remote && (
        <SmallAction
          label="重新载入磁盘版本"
          disabled={execution.running}
          onClick={() => (dirty ? confirmDiscard(true) : R((n) => n + 1))}
        >
          <RotateCw size={14} />
        </SmallAction>
      )}
      {[".qmd", ".rmd", ".svg"].includes(file.type) || isPackage || tabular ? (
        <div
          className="rs-authoring-mode"
          role="group"
          aria-label={t("编辑模式")}
        >
          <button
            type="button"
            aria-pressed={source}
            onClick={() => switchView(false, true)}
          >
            {t("源码")}
          </button>
          <button
            type="button"
            aria-pressed={!source}
            onClick={() => switchView(false, false)}
          >
            {t(isPackage ? "程序包" : tabular ? "表格预览" : file.type === ".svg" ? "预览" : "可视编辑")}
          </button>
        </div>
      ) : (
        (file.type === ".ipynb" || cells.length > 0) && (
          <SmallAction
            label={
              (markedScript ? !source : source) ? "单元视图" : "Notebook 源码"
            }
            selected={markedScript ? !source : source}
            onClick={() => switchView(false, !source)}
          >
            <Code2 size={15} />
          </SmallAction>
        )
      )}
      {!remote &&
        (family ||
          proseFile ||
          [".cnb", ".nb", ".pdf"].includes(file.type)) && (
          <button
            type="button"
            className="rs-run-action"
            aria-label={t(
              file.type === ".nb"
                ? "在 Mathematica 中打开"
                : "在原生应用中打开",
            )}
            title={t(
              file.type === ".ipynb" ? "在 VS Code 中打开" : "在原生应用中打开",
            )}
            onClick={async () => {
              if (dirty && !(await save())) return;
              try {
                await api(prefix + "/open-native", "POST", {
                  path,
                  folder_key: folderKey,
                });
              } catch (e) {
                E(e.message);
              }
            }}
          >
            <ExternalLink size={13} />
            {[".nb", ".cnb"].includes(file.type) &&
              t(
                file.type === ".nb"
                  ? "在 Mathematica 中打开"
                  : "在原生应用中打开",
              )}
          </button>
        )}
      <SmallAction
        label="在文件夹中显示"
        onClick={() =>
          remote
            ? revealInTree(path, false)
            : api(prefix + "/reveal", "POST", { path }).catch((e) =>
                E(e.message),
              )
        }
      >
        <Folder size={14} />
      </SmallAction>
      {!locked &&
        [".qmd", ".rmd"].includes(file.type) &&
        (["html", "pdf"] as const).map((format) => (
          <SmallAction
            key={format}
            label={t("生成文档") + " · " + format.toUpperCase()}
            disabled={execution.running || execution.sending}
            onClick={() => execution.run(null, undefined, false, format)}
          >
            <span style={{ fontSize: 11, fontWeight: 600 }}>
              {format.toUpperCase()}
            </span>
          </SmallAction>
        ))}
      {proseFile && (
        <SmallAction
          label={preview ? "编辑笔记" : "预览笔记"}
          selected={preview}
          onClick={() => switchView(!preview)}
        >
          {preview ? <Pencil size={14} /> : <Eye size={15} />}
        </SmallAction>
      )}
      {file.type === ".tex" && (
        <SmallAction
          label={outputPdfName(path)}
          selected={pdfPreview}
          onClick={() => setPdfPreview((v) => !v)}
        >
          <BookOpen size={14} />
        </SmallAction>
      )}
      {pluto && !remote && !locked && (
        <SmallAction
          label="运行关联单元（包含依赖和下游）"
          disabled={
            !structured ||
            execution.running ||
            execution.sending ||
            !engine?.available ||
            !cellFamily(cells[codeIndex])
          }
          onClick={() => {
            const cell = target("cell", codeIndex);
            if (cell) void dispatchRun({ ...cell, linked: true });
          }}
        >
          <Workflow size={15} />
        </SmallAction>
      )}
      {!remote && !locked && ["c", "cpp", "fortran"].includes(family) && (
        <SmallAction
          label="调试至光标行"
          disabled={
            execution.running || execution.sending || !engine?.available
          }
          onClick={debugAtCursor}
        >
          <Bug size={15} />
        </SmallAction>
      )}
    </>
  );
  const fileViewer = file && file.text == null && !image;
  const imageViewer = image || (file?.type === ".svg" && !source && file.text != null);
  const fileActions = (
    <>
      <SmallAction
        data-file-menu
        label={tr("File actions", "文件操作")}
        selected={!!fileMenu}
        aria-expanded={!!fileMenu}
        aria-haspopup="dialog"
        onClick={(e) =>
          setFileMenu(fileMenu ? null : atButton(e.currentTarget))
        }
      >
        {fileViewer ? <Folder size={15} /> : <Ellipsis size={15} />}
      </SmallAction>
      {fileMenu && (
        <Nearby
          className="rs-file-pop"
          anchor={fileMenu}
          close={() => setFileMenu(null)}
          label={tr("File actions", "文件操作")}
        >
          <div
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("button"))
                setFileMenu(null);
            }}
          >
            {filePath}
            {fileTools}
          </div>
        </Nearby>
      )}
    </>
  );
  const viewerBar = { title: filePath, actions: fileActions, close: closePane };
  const textEditor = file?.text != null && (
    <ResearchCodeEditor
      value={draft}
      language={file.type}
      script={!pluto}
      contextLanguage={(view) => cellFamily(cells[cellAt(view)])}
      contextActions={(view) => {
        const i = cellAt(view);
        return editorRuns(view, i < 0 ? null : i);
      }}
      label={t("文件内容")}
      locked={locked}
      results={nativeResults}
      executing={execution.running ? execution.job?.cell_index : undefined}
      onRunSection={
        (markedScript || proseFile || isPackage) && cells.length && !locked
          ? (i) => {
              const family = cellFamily(cells[i]);
              if (!family) return;
              if (available.effective?.[family]?.available) runCell(i);
              else configureRuntime({ family, path });
            }
          : undefined
      }
      disableRun={execution.running || execution.sending}
      runtimes={available.effective}
      onActive={(view) => {
        activeEditor.current = { index: null, view };
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        setCursor({
          line: line.number,
          column: view.state.selection.main.head - line.from + 1,
        });
        if (markedScript || proseFile || isPackage) {
          const current = cellAt(view);
          setCellIndex(current < 0 ? null : current);
          if (cells[current]?.id) C(cells[current].id);
        }
      }}
      onReady={(view) => {
        textRef.current = view;
        activeEditor.current = { index: null, view };
        if (proseFile && viewport.restore(view) && proseSelection.current) {
          const { anchor, head } = proseSelection.current, end = view.state.doc.length;
          view.dispatch({ selection: { anchor: Math.min(anchor, end), head: Math.min(head, end) } });
        }
      }}
      onChange={edit}
      onSelection={onSelection}
    />
  );
  return (
    <div
      className="rs-document"
      onMouseUp={(e) => {
        if (
          (e.target as HTMLElement).closest(
            ".rs-nb-output,.rs-nb-markdown,.rs-native-body,.rs-native-result,.rs-markdown",
          ) &&
          !(e.target as HTMLElement).closest(".cm-editor")
        ) {
          const selection = window.getSelection();
          if (selection && e.currentTarget.contains(selection.anchorNode))
            onSelection?.(selection.toString().slice(0, 2400));
        }
      }}
      onKeyDownCapture={(e) => {
        if (
          (notebook && !source) ||
          (e.target as HTMLElement).closest('[role="dialog"]')
        )
          return;
        if (
          e.key !== "Enter" ||
          (!e.shiftKey && !e.ctrlKey && !e.metaKey) ||
          !(e.target as Element).closest(".cm-content") ||
          !engine?.available ||
          locked
        )
          return;
        const chunk =
          e.shiftKey ||
          isPackage ||
          file?.type === ".nb" ||
          file?.type === ".cnb" ||
          pluto;
        const picked =
          target("selection") ||
          (chunk ? target("cell") : null) ||
          target("line");
        if (!picked) return;
        if (execution.sending || execution.running) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        dispatchRun(picked);
        if (e.shiftKey && picked.mode === "cell") {
          const next = (e.target as Element)
            .closest(".rs-nb-cell")
            ?.nextElementSibling?.querySelector<HTMLElement>(".cm-content");
          next?.focus();
        } else if (e.shiftKey && picked.mode === "line") {
          const view = activeEditor.current?.view;
          if (view) {
            const doc = view.state.doc;
            const next = doc.lineAt(view.state.selection.main.head).number + 1;
            if (next <= doc.lines)
              view.dispatch({
                selection: { anchor: doc.line(next).from },
                scrollIntoView: true,
              });
          }
        }
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "s") {
          e.preventDefault();
          void save();
        }
      }}
    >
      {remote && discard && (
        <div className="rs-error" role="alert">
          <span>{t("放弃未保存的修改并重新载入？")}</span>
          <Button onClick={() => confirmDiscard(false)}>{t("取消")}</Button>
          <Button
            onClick={async () => {
              const original = currentDraft.current;
              confirmDiscard(false);
              try {
                const saved = await remote.read(path);
                if (original !== currentDraft.current) return;
                storage.removeItem(key);
                documentChanges.dispatchEvent(
                  new CustomEvent(key, { detail: { body: saved.text, saved } }),
                );
                onRemoteEdit?.();
              } catch (e) {
                E(e.message);
              }
            }}
          >
            {t("重新载入磁盘版本")}
          </Button>
        </div>
      )}
      {closingKernel &&
        closingKernel === execution.kernel?.id &&
        createPortal(
          <Modal
            title={kernelAction}
            close={cancelShutdown}
            className="rs-kernel-confirm"
          >
            <div className="rs-form">
              <strong dir="auto">{path}</strong>
              {execution.running && <p>{t("当前计算将停止。")}</p>}
              <p>
                {t(
                  execution.kernel.owned
                    ? "关闭后会清空内存中的变量，保留文件和已有输出。"
                    : "仅断开 Atlas 与此内核的连接，外部内核会继续运行。",
                )}
              </p>
              <footer>
                <button
                  type="button"
                  className="btn"
                  autoFocus
                  onClick={cancelShutdown}
                >
                  {t("取消")}
                </button>
                <Button primary disabled={execution.sending} onClick={shutdown}>
                  {t(kernelAction)}
                </Button>
              </footer>
            </div>
          </Modal>,
          document.body,
        )}
      {error && (
        <div className="rs-error" role="alert">
          {error}
          {file && (
            <button
              onClick={() => {
                storage.removeItem(key);
                onRemoteEdit?.(path);
                documentChanges.dispatchEvent(
                  new CustomEvent(key, { detail: { reload: true } }),
                );
              }}
            >
              {t("重新载入磁盘版本")}
            </button>
          )}
        </div>
      )}
      {!file ? (
        <>
          <PaneClose close={closePane} corner />
          {!error && <Busy />}
        </>
      ) : (
        <>
          {!fileViewer && <header
            className="rs-doc-bar"
            data-pane-drag
            data-book={notebookTools || undefined}
            data-prose={proseFile || undefined}
          >
            {notebookTools ? (
              <div className="rs-nb-slot" ref={setToolHost} />
            ) : (
              filePath
            )}
            {dirty && (
              <span className="rs-unsaved" title={t("未保存")}>
                •
              </span>
            )}
            {!notebookTools && <div className="rs-spacer" />}
            {family && !isSnapshot && !(notebook && !source && book) && (
              <button
                type="button"
                className="rs-runtime-file"
                title={[
                  t("文件运行环境"),
                  runtimeTitle(engine),
                  family === "jupyter" && kernelEnvironment(engine),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                aria-label={t("文件运行环境")}
                onClick={() =>
                  configureRuntime({ family, path, kernel: embedded })
                }
              >
                <Cpu size={13} />
                <span>
                  <RuntimeLabel
                    label={
                      runtimeTitle(engine) ||
                      t(family === "jupyter" ? "选择内核" : "选择运行程序")
                    }
                  />
                </span>
                <ChevronDown size={11} />
              </button>
            )}
            {imageViewer && <div className="rs-image-slot" ref={setToolHost} />}
            <div className="rs-file-tools">{fileTools}</div>
            {fileActions}
            {!locked && execution.kernel?.id && (
              <VariableBrowser
                key={execution.kernel.id}
                session={session}
                busy={execution.running || execution.sending}
              />
            )}
            {!locked && file.text != null && (
              <SmallAction label="保存" disabled={!dirty} onClick={save}>
                <Save size={15} />
              </SmallAction>
            )}
            {!locked &&
              (family || execution.running) &&
              !(notebook && !source && book) && (
                <div className="rs-execution-controls">
                  {!structured &&
                    !notebook &&
                    !proseFile &&
                    partial(family) && (
                      <SmallAction
                        label={target("selection") ? "运行选区" : "运行当前行"}
                        disabled={
                          !engine?.available ||
                          execution.running ||
                          execution.sending ||
                          !(target("selection") || target("line"))
                        }
                        onClick={() => {
                          const picked = target("selection") || target("line");
                          if (picked) dispatchRun(picked);
                        }}
                      >
                        <ListVideo size={14} />
                      </SmallAction>
                    )}
                  {execution.running ? (
                    <button
                      type="button"
                      className="rs-run-action"
                      onClick={() => execution.control("interrupt")}
                      disabled={execution.sending}
                    >
                      <Square size={12} />
                      {t("中断运行")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rs-run-action"
                      title={
                        engine?.available
                          ? runtimeTitle(engine)
                          : t("本机未找到此计算环境")
                      }
                      disabled={
                        !engine?.available ||
                        execution.sending ||
                        (notebook &&
                          !book?.cells.some((c) => c.cell_type === "code")) ||
                        (cellBased &&
                          !(isPackage && source) &&
                          !(file.type === ".md" && selected && preview) &&
                          !target("cell", codeIndex))
                      }
                      onClick={primaryRun}
                    >
                      <Play size={12} />
                      {t(
                        notebook
                          ? "运行全部单元"
                          : cellBased && !(isPackage && source)
                            ? "运行单元"
                            : file.type === ".tex"
                              ? "排版"
                              : ["c", "cpp", "fortran"].includes(family)
                                ? "构建并运行"
                                : "运行",
                      )}
                    </button>
                  )}
                  {(notebook ||
                    cells.length > 0 ||
                    partial(family) ||
                    execution.job) && (
                    <SmallAction
                      label="运行选项"
                      onClick={(e) => runMenu(e.currentTarget)}
                    >
                      <ChevronDown size={13} />
                    </SmallAction>
                  )}
                  {execution.kernel && (
                    <SmallAction
                      label={kernelAction}
                      disabled={execution.sending}
                      onClick={askToCloseKernel}
                    >
                      {execution.kernel.owned ? (
                        <Power size={14} />
                      ) : (
                        <Unplug size={14} />
                      )}
                    </SmallAction>
                  )}
                </div>
              )}
            <PaneClose close={closePane} />
          </header>}
          {file.type === ".svg" && !source && file.text != null ? (
            <FileImage host={toolHost} url={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(draft)} name={file.name} />
          ) : tabular && !source && file.text != null ? (
            <FileTable
              text={draft}
              source={() => setSource(true)}
              separator={file.type === ".tsv" ? "\t" : ","}
            />
          ) : proseFile && preview ? (
            <FileMarkdown viewport={viewport} path={path} text={draft} imageSource={mediaSource} openFile={openFile} />
          ) : file.type === ".ipynb" && file.text != null ? (
            <React.Suspense fallback={<Busy />}>
              <ResearchNotebook
                toolbarHost={toolHost}
                session={session}
                draft={draft}
                book={book}
                locked={locked}
                change={(text, value) => {
                  if (value && currentDraft.current !== text)
                    localBook.current = { text, book: value };
                  edit(text);
                }}
                onSelection={onSelection}
                kernelLanguage={
                  engine?.language ||
                  (engine?.kind === "python-kernel" ? "python" : undefined)
                }
                source={source}
                onCell={focusCell}
                canRun={
                  !locked && (!available.effective || !!engine?.available)
                }
                running={execution.running}
                sending={execution.sending}
                kernel={execution.kernel}
                closeKernel={askToCloseKernel}
                runtimeLabel={runtimeTitle(engine)}
                runtimePath={kernelEnvironment(engine)}
                pickKernel={() =>
                  configureRuntime({
                    family: "jupyter",
                    path,
                    kernel: embedded,
                  })
                }
                control={(op, i) => void execution.control(op, engine?.id, i)}
                previews={execution.job?.previews}
                samples={execution.job?.samples}
                externalKernel={engine?.kind === "live"}
                run={(picked) => dispatchRun(picked)}
                selectedCode={(i) => target("selection", i)}
                runOptions={runMenu}
                imageSource={mediaSource}
                executing={
                  execution.running
                    ? execution.job?.progress
                      ? execution.job.progress.active
                      : execution.job?.cell_index
                    : undefined
                }
              />
            </React.Suspense>
          ) : structured ||
            (!source &&
              [".nb", ".cnb"].includes(file.type) &&
              (cells.length ||
                (file.type === ".nb"
                  ? /Notebook\s*\[\s*\{\s*\}/.test(draft)
                  : /"cells"\s*:\s*\[\s*\]/.test(draft)))) ? (
            <React.Suspense fallback={<Busy />}>
              <ResearchCellView
                {...{ cells, draft, edit, locked, onSelection }}
                viewport={proseFile ? viewport : undefined}
                ext={file.type}
                editorRuns={editorRuns}
                rangeRuns={rangeRuns}
                results={nativeResults}
                wolframSession={session}
                imageSource={mediaSource}
                onCell={focusCell}
                canRun={(c) => {
                  const family = cellFamily(c);
                  return family
                    ? !!available.effective?.[family]?.available
                    : undefined;
                }}
                pickRuntime={(c) =>
                  configureRuntime({ family: cellFamily(c), path })
                }
                executeCell={!locked ? runCell : undefined}
                interruptCell={(i) =>
                  void execution.control("interrupt", engine?.id, i)
                }
                busy={execution.running || execution.sending}
                executing={
                  execution.running ? execution.job?.cell_index : undefined
                }
              />
            </React.Suspense>
          ) : file.text != null ? (
            <React.Suspense fallback={<Busy />}>
              {pdfPreview && file.type === ".tex" ? (
                <div className="rs-tex-split">
                  {textEditor}
                  <div className="rs-tex-preview">
                    {execution.preview_pdf ? (
                      <FilePdf
                        title={execution.preview_pdf}
                        bar={{ title: outputPdfName(path), close: () => setPdfPreview(false) }}
                        url={
                          remote
                            ? remote.media(execution.preview_pdf) +
                              "&v=" +
                              execution.job?.id
                            : "/api/v1/" +
                              prefix +
                              "/media?path=" +
                              encodeURIComponent(execution.preview_pdf) +
                              "&v=" +
                              encodeURIComponent(
                                [execution.job?.id, execution.job?.status].join(
                                  "-",
                                ),
                              )
                        }
                      />
                    ) : (
                      <div className="rs-tex-empty">
                        <SmallAction label="关闭预览" onClick={() => setPdfPreview(false)}><X size={13} /></SmallAction>
                        <p>{t("排版后在此显示 PDF。")}</p>
                        {!locked && (
                          <Button
                            disabled={
                              !engine?.available ||
                              execution.sending ||
                              execution.running
                            }
                            onClick={primaryRun}
                          >
                            {t("排版")}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                textEditor
              )}
            </React.Suspense>
          ) : image ? (
            <FileImage host={toolHost} url={url} name={file.name} />
          ) : file.type === ".pdf" ? (
            <FilePdf bar={viewerBar} title={file.name} url={url} size={file.size} linkPage={linkPage} />
          ) : (
            <FilePreview bar={viewerBar} name={file.name} version={file.stamp} target={remote
              ? { kind: "remote", id: remote.view, path }
              : { kind: "research", id: prefix.slice(prefix.lastIndexOf("/") + 1), path, folder_key: folderKey }} />
          )}
          <footer className="rs-status">
            {execution.job?.output_notice && (
              <button
                type="button"
                className="rs-run-failure"
                onClick={() => visitRun(execution.job.id)}
              >
                {t(execution.job.output_notice)}
              </button>
            )}
            {execution.job?.status === "failed" && (
              <button
                type="button"
                className="rs-run-failure"
                onClick={() => visitRun(execution.job.id)}
                title={t(execution.job.error || "查看运行输出")}
              >
                {t("运行失败，查看输出")}
              </button>
            )}
            <span>
              {file.type === ".md"
                ? "Markdown"
                : available.languages?.[family] ||
                  file.type.slice(1).toUpperCase()}
            </span>
            <span>{t(locked || file.text == null ? "只读" : dirty ? "未保存" : "已保存")}</span>
            {!structured && !notebook && cursor && (
              <span>{t("行 {line}，列 {column}", cursor)}</span>
            )}
            {execution.job && execution.job.status !== "failed" && (
              <button
                className="rs-status-output"
                type="button"
                onClick={() => visitRun(execution.job.id)}
              >
                {t("查看运行输出")}
              </button>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
const ArticleReader = onDemand(
  () => import("./ArticleReader").then((m) => ({ default: m.ArticleReader })),
  ({ closePane }) => (
    <>
      <PaneClose close={closePane} corner />
      <Busy />
    </>
  ),
);

export function ResearchPaper({
  bar,
  work,
  prefix,
  library,
  slot,
  closePane,
  active,
  pid,
  onFile,
  ask,
  refresh,
  onError,
}: any) {
  const [paper, setPaper] = useState<Row | null>(null),
    [chosen, select] = useState("");
  const [error, fail] = useState("");
  const key = projectPaperKey(library, pid, slot, work);
  useEffect(() => {
    if (active && !chosen) onFile({ owner: pid, paper: work });
  }, [active, chosen, onFile, pid, work]);
  useEffect(() => {
    let live = true;
    api(prefix + "/papers/" + encodeURIComponent(work))
      .then((result) => {
        if (!live) return;
        setPaper(result);
        const prev = localStorage.getItem(key + ":asset");
        const readable = result.choices.filter((a) => a.readable);
        select(
          readable.find((a) => a.id === prev)?.id ||
            result.asset?.id ||
            readable.find((a) => /\.pdf$/i.test(a.filename))?.id ||
            readable[0]?.id ||
            "",
        );
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
    };
  }, [prefix, work, key]);
  if (error || !paper)
    return (
      <>
        <PaneClose close={closePane} corner />
        {error ? (
          <p className="rs-error" role="alert">
            {error}
          </p>
        ) : (
          <Busy />
        )}
      </>
    );
  const choices = paper.choices.filter((a) => a.readable),
    asset = choices.find((a) => a.id === chosen);
  const meta = paper.record.data;
  const choose = (id: string) => {
    localStorage.setItem(key + ":asset", id);
    select(id);
  };
  const original = choices.length > 1 ? (
    <select
      className="rs-paper-original"
      aria-label={t("原件")}
      title={asset?.filename || t("原件")}
      value={chosen}
      onChange={(e) => choose(e.target.value)}
    >
      {choices.map((a) => (
        <option key={a.id} value={a.id}>{a.filename}</option>
      ))}
    </select>
  ) : null;
  return (
    <div className="rs-paper">
      {asset ? (
        <ProjectOriginal
          key={asset.id}
          bar={original ? { ...bar, title: original } : bar}
          {...{ pid, work, active, onFile, ask, refresh, onError, closePane }}
          storage={key + ":" + asset.id}
          title={paper.record.title}
          asset={asset}
          openOther={() => {
            const pdf = choices.find((a) => /\.pdf$/i.test(a.filename));
            if (pdf) choose(pdf.id);
            else onError(t("没有可用的 PDF 原件"));
          }}
        />
      ) : (
        <article className="rs-overview rs-paper-metadata">
          <PaneClose close={closePane} />
          {original}
          {bar?.actions}
          <h1>{paper.record.title}</h1>
          <p>
            {[
              meta.authors
                ?.map?.((a: any) => (typeof a === "string" ? a : a.name))
                .filter(Boolean)
                .join(", "),
              meta.year,
              meta.journal,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {meta.abstract && (
            <section>
              <h2>{t("原文摘要")}</h2>
              <Answer run={{ answer: meta.abstract }} open={() => {}} />
            </section>
          )}
          <p className="rs-muted">{t("这篇课题文献尚无可读原件。")}</p>
        </article>
      )}
    </div>
  );
}

function ProjectOriginal({
  bar,
  pid,
  work,
  active,
  onFile,
  ask,
  refresh,
  onError,
  storage,
  title,
  asset,
  openOther,
  closePane,
}: any) {
  const position = useReaderPosition(storage);
  const pos = position.getPos();
  const [pick, select] = useState<any>(null);
  const section = pos.page ?? pos.section ?? 0;
  useEffect(() => {
    if (active) onFile({ owner: pid, paper: work, asset: asset.id, section });
  }, [active, pid, work, asset.id, section, onFile]);
  const act = async (fn: () => any) => {
    try {
      await fn();
    } catch (e) {
      onError(e.message);
    }
  };
  const tab = {
    id: work + ":" + asset.id,
    asset: asset.id,
    work,
    title,
    filename: asset.filename,
    version: asset.version,
    label: asset.label,
    state: asset.state,
  };
  return (
    <React.Suspense
      fallback={
        <>
          <PaneClose close={closePane} corner />
          <Busy />
        </>
      }
    >
      <ArticleReader
        bar={bar}
        tab={tab}
        closePane={closePane}
        {...position}
        selection={pick && { locator: pick }}
        onPick={select}
        inlineNotes
        ask={(clip) =>
          ask({
            ...clip,
            origin: { scope: pid, obj: { id: work, kind: "work", title } },
          })
        }
        act={act}
        refresh={refresh}
        openOther={openOther}
        savePdf={() =>
          act(() => api("literature/assets/" + asset.id + "/save-pdf", "POST"))
        }
      />
    </React.Suspense>
  );
}

function DirectPapers({ papers, selected, select, side, open }: any) {
  const ui = useDesk();
  const rows = useSourceSelection(
    papers.map((r: Row) => r.id),
    selected,
    select,
  );
  return (
    <>
      {papers.map((r) => (
        <button
          key={r.id}
          data-name-row
          className={
            "rs-tree-row" + (rows.ids.includes(r.id) ? " selected" : "")
          }
          aria-pressed={rows.ids.includes(r.id)}
          title={r.title}
          onClick={(e) => {
            rows.pick(r.id, e);
            if (!e.detail) open(r);
          }}
          onDoubleClick={() => open(r)}
          onContextMenu={(e) => {
            e.preventDefault();
            const ids = rows.context(r.id);
            ui.setMenu({
              origin: e.currentTarget,
              x: e.clientX,
              y: e.clientY,
              actions: [
                { label: t("打开"), run: () => open(r) },
                { label: t("在新窗口打开"), run: () => side(r) },
                { label: t("发送到 AI 对话"), run: () => ui.sendToChat({libraryWorks: ids}) },
                ...shareActions(ids.map((id) => ({ kind: "work", id }))),
              ],
            });
          }}
        >
          <span className="rs-indent" />
          <BookOpen size={14} />
          <span data-folder-label>{r.title}</span>
        </button>
      ))}
    </>
  );
}
export function ResearchReferences({
  prefix,
  data,
  open,
  reload,
  onError,
  selected,
  select,
  side,
}: any) {
  const [pick, P] = useState(false),
    [term, T] = useState(""),
    [hits, H] = useState<Row[]>([]),
    [busy, B] = useState(""),
    [added, A] = useState<string[]>([]);
  useEffect(() => {
    if (!pick) return;
    let live = true;
    const timer = setTimeout(
      () =>
        api("literature/query", "POST", { table: true, q: term, limit: 40 })
          .then((r) => {
            if (live) H(r.items);
          })
          .catch((e) => {
            if (live) onError(e.message);
          }),
      140,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [term, pick]);
  const ids = new Set([...data.references.map((r) => r.id), ...added]);
  return (
    <section className="rs-project-papers">
      <button className="rs-tree-row" onClick={() => P(true)}>
        <Plus size={14} />
        <span>{t("从馆藏添加")}</span>
      </button>
      {data.references.length > 0 && (
        <nav aria-label={t("课题文献目录")}>
          <DirectPapers
            papers={data.references}
            {...{ selected, select, side, open }}
          />
          <FolderNameHint />
        </nav>
      )}
      {pick && (
        <Modal title="从馆藏添加" close={() => P(false)}>
          <div className="rs-picker">
            <label>
              <Search size={15} />
              <input
                autoFocus
                value={term}
                onChange={(e) => T(e.target.value)}
                placeholder={t("搜索文献")}
              />
            </label>
            <div>
              {hits.map((r) => (
                <button
                  key={r.id}
                  disabled={ids.has(r.id) || !!busy}
                  onClick={async () => {
                    B(r.id);
                    try {
                      await api(prefix + "/references", "POST", { work: r.id });
                      A((prev) => [...prev, r.id]);
                      reload();
                    } catch (e) {
                      onError(e.message);
                    } finally {
                      B("");
                    }
                  }}
                >
                  <BookOpen size={14} />
                  <span>{r.title}</span>
                  {ids.has(r.id) ? <Check size={14} /> : <Plus size={14} />}
                </button>
              ))}
              {!hits.length && <p>{t("没有匹配的文献")}</p>}
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
type RunUsage = {
  finished: boolean;
  scope: "process_tree" | "external_kernel";
  elapsed_seconds: number;
  cpu_percent?: number | null;
  average_cpu_percent?: number | null;
  rss_bytes?: number | null;
  peak_rss_bytes?: number | null;
  partial?: boolean;
};

function runDuration(seconds: number) {
  if (seconds < 60) {
    const short = seconds < 1;
    return (short ? seconds * 1000 : seconds).toLocaleString(localeTag(), {
      style: "unit",
      unit: short ? "millisecond" : "second",
      maximumFractionDigits: short ? 0 : 1,
    });
  }
  const whole = Math.floor(seconds);
  const parts = [Math.floor(whole / 60), whole % 60];
  if (parts[0] >= 60)
    parts.splice(0, 1, Math.floor(whole / 3600), parts[0] % 60);
  return parts
    .map((v, i) => (i ? String(v).padStart(2, "0") : String(v)))
    .join(":");
}

function RunResourceUsage({
  usage,
  status,
}: {
  usage: RunUsage;
  status: string;
}) {
  const external = usage.scope === "external_kernel";
  const stale =
    !usage.finished && status !== "running" && status !== "stopping";
  const cpu = usage.finished ? usage.average_cpu_percent : usage.cpu_percent;
  const bytes = usage.finished ? usage.peak_rss_bytes : usage.rss_bytes;
  const gib = bytes != null && bytes >= 1024 ** 3;
  const number = (n: number, digits: number) =>
    n.toLocaleString(localeTag(), { maximumFractionDigits: digits });
  return (
    <div className="rs-usage">
      <dl className="rs-run-resources" aria-label={t("运行资源")}>
        {!external && (
          <>
            <div title={t("100% 对应一个逻辑核心，多核计算可超过 100%。")}>
              <dt>
                {t(usage.finished ? "平均 CPU" : stale ? "最近 CPU" : "CPU")}
              </dt>
              <dd>{cpu == null ? "—" : number(cpu, 1) + "%"}</dd>
            </div>
            <div
              title={t(
                "运行进程及其子进程的驻留内存。峰值取运行期间观测到的最大值。",
              )}
            >
              <dt>
                {t(usage.finished ? "峰值内存" : stale ? "最近内存" : "内存")}
              </dt>
              <dd>
                {bytes == null
                  ? "—"
                  : number(bytes / 1024 ** (gib ? 3 : 2), 1) +
                    (gib ? " GiB" : " MiB")}
              </dd>
            </div>
          </>
        )}
        <div>
          <dt>{t("耗时")}</dt>
          <dd>{runDuration(usage.elapsed_seconds)}</dd>
        </div>
      </dl>
      {external && <small>{t("已连接已有内核，仅显示本次运行耗时。")}</small>}
      {!external && usage.partial && (
        <small>{t("系统限制了部分子进程的采样。")}</small>
      )}
    </div>
  );
}

export function ResearchRunPanel({
  prefix,
  runs,
  fileRevision,
  job,
  panelTab,
  setTab,
  openFile,
  cite,
  visitRun,
  reload,
  onError,
  layoutKey,
  folderKey,
  terminalAt,
  close,
}: any) {
  const [record, A] = useState<Row | null>(null),
    [height, H] = useState(() =>
      Math.max(
        120,
        Number(localStorage.getItem(layoutKey + ":run-height")) || 195,
      ),
    );
  const [toolbar, setToolbar] = useState<HTMLSpanElement | null>(null);
  const [missing, setMissing] = useState("");
  useEffect(() => setMissing(""), [job, fileRevision, prefix]);
  const current =
      job && job !== missing
        ? job
        : runs.find((r: Row) => r.id !== missing)?.id,
    reloadRef = useRef(reload),
    errorRef = useRef(onError);
  reloadRef.current = reload;
  errorRef.current = onError;
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout>,
      wasActive = false;
    A(null);
    async function poll() {
      try {
        const r = await api(prefix + "/runs/" + current + "?cell_output=true");
        if (!live) return;
        A(r);
        const finalSamplePending =
          r.status === "cancelled" &&
          r.resources &&
          !r.resources.finished &&
          Date.now() / 1000 -
            r.resources.started_at -
            r.resources.elapsed_seconds <
            10;
        if (
          ["running", "queued", "stopping"].includes(r.status) ||
          finalSamplePending
        ) {
          wasActive = true;
          timer = setTimeout(poll, 850);
        } else if (wasActive) reloadRef.current();
      } catch (e) {
        if (live && e.status === 404) {
          setMissing(current);
          reloadRef.current();
        } else if (live) errorRef.current(e.message);
      }
    }
    if (current && panelTab !== "terminal") void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [prefix, current, panelTab === "terminal", fileRevision]);
  const tabNames = { terminal: "终端", run: "运行", details: "详情" };
  const outputLink = (path: string) => (
    <div className="rs-output" key={path}>
      <button title={path} onClick={() => openFile(path)}>
        <File size={14} />
        <span>{path.split("/outputs/").at(-1)}</span>
      </button>
      <SmallAction label="引用到课题笔记" onClick={() => cite(path)}>
        <Link2 size={13} />
      </SmallAction>
    </div>
  );
  return (
    <section className="rs-run-panel" style={{ height }}>
      <div
        className="rs-sash"
        role="separator"
        tabIndex={0}
        aria-label={t("调整底部面板高度")}
        onKeyDown={(e) => {
          if (["ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            const max =
              e.currentTarget.parentElement.parentElement.clientHeight - 90;
            const h = Math.max(
              120,
              Math.min(max, height + (e.key === "ArrowUp" ? 16 : -16)),
            );
            H(h);
            localStorage.setItem(layoutKey + ":run-height", String(h));
          }
        }}
        onPointerDown={(e) => {
          if (!canStartDrag(e)) return;
          const grip = e.currentTarget,
            start = e.clientY,
            original = grip.parentElement.getBoundingClientRect().height,
            max = grip.parentElement.parentElement.clientHeight - 90;
          grip.setPointerCapture(e.pointerId);
          grip.onpointermove = (ev) =>
            H(Math.max(115, Math.min(max, original + start - ev.clientY)));
          grip.onlostpointercapture = () => {
            grip.onpointermove = null;
            localStorage.setItem(
              layoutKey + ":run-height",
              String(grip.parentElement.getBoundingClientRect().height),
            );
          };
        }}
      />
      <header role="tablist">
        {Object.entries(tabNames).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={panelTab === key}
            onClick={() => setTab(key)}
          >
            {t(label)}
          </button>
        ))}
        <span className="rs-spacer" />
        <span className="rs-terminal-tools" ref={setToolbar} />
        {panelTab !== "terminal" && runs.length > 0 && (
          <ResearchToolbarSelect
            className="rs-history-picker"
            label={t("选择运行记录")}
            value={current}
            options={runs.map((r) => ({
              value: r.id,
              label: r.name + " · " + stamp(r.created),
            }))}
            onChange={visitRun}
          />
        )}
        <SmallAction label="收起底部面板" onClick={close}>
          <X size={14} />
        </SmallAction>
      </header>
      {panelTab === "terminal" ? (
        <React.Suspense fallback={<Busy />}>
          <ResearchTerminal
            key={layoutKey}
            {...{ prefix, folderKey, layoutKey, toolbar, terminalAt }}
          />
        </React.Suspense>
      ) : (
        <div className="rs-run-body">
          {!current ? (
            <p className="rs-muted">{t("尚无运行记录")}</p>
          ) : record?.job !== current ? (
            <Busy />
          ) : (
            <>
              <div className="rs-run-title">
                <Terminal size={14} />
                <strong>{record.name}</strong>
                <span>{L(record.status)}</span>
                {record.stdout && record.status === "succeeded" && (
                  <SmallAction
                    label="引用到课题笔记"
                    onClick={() => cite("runs/" + record.run + "/stdout.txt")}
                  >
                    <Link2 size={13} />
                  </SmallAction>
                )}
                {["running", "queued"].includes(record.status) && (
                  <SmallAction
                    label="停止"
                    onClick={async () => {
                      try {
                        await api("jobs/" + current + "/cancel", "POST", {});
                      } catch (e) {
                        onError(e.message);
                      }
                    }}
                  >
                    <Square size={12} />
                  </SmallAction>
                )}
              </div>
              {record.resources && (
                <RunResourceUsage
                  usage={record.resources}
                  status={record.status}
                />
              )}
              {panelTab === "details" ? (
                <dl className="rs-run-details">
                  <dt>{t("计算环境")}</dt>
                  <dd>
                    {record.engine.runtime?.label || record.engine.name} ·{" "}
                    {record.engine.runtime?.target || record.engine.executable}
                  </dd>
                  <dt>{t("运行时的代码")}</dt>
                  <dd>
                    {record.source ? (
                      <button onClick={() => openFile(record.source)}>
                        {record.source}
                      </button>
                    ) : (
                      t("文件已删除")
                    )}
                  </dd>
                  <dt>SHA-256</dt>
                  <dd>{record.sha}</dd>
                  <dt>{t("工作目录")}</dt>
                  <dd>{record.cwd}</dd>
                </dl>
              ) : (
                <>
                  {record.execution &&
                    record.cell_outputs?.flat().length > 0 && (
                      <div className="rs-nb-output" aria-label={t("单元输出")}>
                        {record.cell_outputs.flat().map((o, i) => (
                          <NotebookOutput key={i} output={o} />
                        ))}
                      </div>
                    )}
                  {(record.stdout || record.stderr || record.error) && (
                    <pre>
                      {[record.stdout, record.stderr, record.error]
                        .filter(Boolean)
                        .join("\n")}
                    </pre>
                  )}
                  {panelTab === "run" && (
                    <>
                      {record.outputs.map(outputLink)}
                      {record.source && (
                        <button
                          className="rs-source"
                          onClick={() => openFile(record.source)}
                        >
                          <FileCode2 size={13} />
                          {t("运行时的代码")}
                        </button>
                      )}
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
