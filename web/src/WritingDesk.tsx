import { canStartDrag } from "./primaryDrag";
import { visiblePoll } from "./visiblePoll";
import { useFloatingWindow } from "./FloatingWindow";
import { FileMarkdown, relativeFile } from "./FileMarkdown";
import { MarkdownViewport } from "./markdownViewport";
import { FileImage } from "./FileImage";
import { isImageFile, isTableFile, isPdfFile, isMarkdownFile } from "./fileTypes";
import { createPortal } from "react-dom";
import { shareFile } from "./FileShare";
import { useNameEditor, type RenameTitle } from "./NameEditor";
import { WritingOutline } from "./WritingOutline";
import type { Heading } from "./writingHeadings";
import { ProjectFileTree } from "./WorkspaceExplorer";
import { navigateTree } from "./treeNavigation";
import React, { useEffect, useRef, useState } from "react";
import { atButton, Nearby, NearbyTitle } from "./Nearby";
import { useEditorBuffer } from "./liveContext";
import {
  ArrowLeft,
  Archive,
  ChevronDown,
  ChevronRight,
  Check,
  Clock3,
  Copy,
  FileCode2,
  Eye,
  FilePlus2,
  FileText,
  Files,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderInput,
  History,
  Image as ImageIcon,
  ListTree,
  MessageSquare,
  PenLine,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Trash2,
  Upload,
  Users,
  X,
  MessageSquarePlus,
  Table2,
  Bold,
  Italic,
  Underline,
  Settings2,
  Download,
  Share2,
  CheckCheck,
} from "lucide-react";
import { api, type Row } from "./shared";
import { AssistantToggle, useDesk, useTreePaths } from "./workspaceUI";
import {
  tr,
  time,
  base,
  outputPdfName,
  parent,
  join,
  pathFor,
  fileData,
  toPoint,
  toUnit,
  download,
  tableTeX,
} from "./writingUtils";
import { SourceEditor, VisualEditor } from "./WritingEditor";
import {
  dropLocation,
  figureItems,
  hasFile,
  isFigure,
  isTeX,
  mapOffset,
  projectFile,
  sourceOffset,
} from "./writingFigures";
import { WritingTools } from "./WritingTools";
import { WritingPdf } from "./WritingPdf";
import { FilePreview } from "./FilePreview";
import FileTable from "./FileTable";
import { FilePdf } from "./FilePdf";
import { Panel, panelTitles } from "./WritingPanels";
import "./writing.css";
import { AiPermissions } from "./AiPermissions";
import { WritingAccess } from "./WritingAccess";
import { ProjectLinks } from "./ProjectLinks";
import {
  CatalogAction,
  ProjectFolders,
  ProjectTable,
  useProjectCatalog,
} from "./ProjectCatalog";
import { ProjectControls, ProjectSections } from "./ProjectSidebar";
import { ConfirmAction } from "./WritingActions";
import { WritingPaper } from "./WritingLibrary";
import { ThemeBackdrop } from "./appearance";
import { WorkspacePanes, PaneClose, type PaneProps } from "./WorkspacePanes";
import { treeDragImage } from "./treeDrag";
import { ResearchTabs } from "./ResearchTabs";
import { pairTexTabs } from "./texTabs";
import {
  openFile,
  focusOrOpenFile,
  selectTab,
  folderPrefix,
  paperPrefix,
} from "./researchLayout";
import { listenForFile } from "./linkTargets";
import {
  arrange,
  buildPrefix,
  counterpart,
  validFiles,
  readWritingLayout,
  restoreWriting,
  panePath,
  preview,
  fileTab,
} from "./writingLayout";
import { useWritingSync } from "./useWritingSync";
import { useFileFind } from "./WritingFind";
import { WritingViewPicker } from "./WritingViewPicker";
import { useWritingPaneMenu } from "./WritingPaneMenu";
import { t } from "./locale";
import { FolderNameHint, WorkingPath } from "./FolderNameHint";

// Generated files and unindexed files never become editable drafts.
function ReadOnlyFile({ mid, name, url, close, linkPage }: {
  linkPage?: {page:number};
  mid: string;
  name: string;
  url: string;
  close?: () => void;
}) {
  const pdf = isPdfFile(name);
  const image = isImageFile(name);
  const title = <span translate="no" title={name}>{base(name)}</span>;
  const download = <a href={url} download={base(name)} title={t("下载")}><Download size={14} /></a>;
  return (
    <section className="wa-editor">
      {pdf ? (
        <FilePdf title={name} url={url} linkPage={linkPage} bar={{ title, actions: download, close }} />
      ) : image ? (
        <FileImage key={name} name={name} url={url} bar={{ title, actions: download, close }} />
      ) : (
        <FilePreview target={{ kind: "writing", id: mid, path: name }} name={name}
          bar={{ title, close }} download={url} version={url} />
      )}
    </section>
  );
}

export default function WritingDesk(props) {
  if (props.project) return <Workspace {...props} />;
  return (
    <>
      <AiPermissions {...props.permissions} />
      <Shelf {...props} />
    </>
  );
}

function Shelf({ open, rev }) {
  const { titlePopup, editTitle } = useNameEditor();
  const [data, D] = useState<any>({ items: [], research: [] }),
    [query, Q] = useState(""),
    [state, S] = useState("active");
  const [dialog, M] = useState<any>(),
    [error, E] = useState(""),
    [busy, B] = useState(false);
  const dialogBox = useRef<HTMLFormElement>(null);
  const dialogTitle = dialog?.file
    ? tr("Import manuscript", "导入稿件")
    : dialog?.copy
      ? tr("Duplicate manuscript", "复制稿件")
      : tr("New manuscript", "新建稿件");
  const floating = useFloatingWindow(dialogBox, dialogTitle, () => { if (!busy) M(null); }, !!dialog);
  const pick = useRef<HTMLInputElement>(null);
  const refresh = () =>
    api("writing")
      .then(D)
      .catch((e) => E(e.message));
  useEffect(() => {
    refresh();
  }, [rev]);
  async function run(fn) {
    if (busy) return;
    B(true);
    E("");
    try {
      await fn();
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  const choose = () => api("research-space/choose-folder", "POST", {});
  const create = async (p) => {
    const obj = await api("writing", "PUT", p);
    M(null);
    open(obj);
  };
  const mode = (id, op) =>
    run(async () => {
      await api("writing/" + id, "PUT", op);
      await refresh();
    });
  const items = data.items.filter(
    (o) =>
      state === o.state &&
      (o.title + " " + o.folder).toLowerCase().includes(query.toLowerCase()),
  );
  function prepare(file?: File) {
    M({
      title: file?.name.replace(/\.[^.]+$/, "") || "",
      file,
      template: "blank",
      research: [],
    });
  }
  return (
    <div
      className="wa-desk wa-shelf"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files[0]) prepare(e.dataTransfer.files[0]);
      }}
    >
      {titlePopup}
      <div className="wa-list">
        <div className="wa-row wa-heading">
          <h1>{tr("Manuscripts", "我的稿件")}</h1>
          <div className="wa-grow" />
          <button
            onClick={() =>
              run(async () => {
                const f = await choose();
                if (!f.cancelled) await create({ ...f, open: true });
              })
            }
          >
            <FolderOpen />
            {tr("Open folder", "打开文件夹")}
          </button>
          <input
            type="file"
            hidden
            accept=".zip,.md,.markdown,.docx"
            ref={pick}
            onChange={(e) => {
              if (e.target.files[0]) prepare(e.target.files[0]);
              e.target.value = "";
            }}
          />
          <button
            onClick={() => M({ title: "", name: "", invite: "", research: [] })}
          >
            <Users />
            {tr("Join", "加入")}
          </button>
          <button onClick={() => pick.current.click()}>
            <Upload />
            {tr("Import", "导入")}
          </button>
          <button className="wa-primary" onClick={() => prepare()}>
            <Plus />
            {tr("New manuscript", "新建稿件")}
          </button>
        </div>
        <div className="wa-row wa-filter">
          {[
            ["active", tr("Recent", "最近")],
            ["archived", tr("Archived", "已归档")],
            ["trash", tr("Trash", "回收站")],
          ].map(([k, v]) => (
            <button key={k} aria-pressed={k === state} onClick={() => S(k)}>
              {v}
            </button>
          ))}
          <div className="wa-grow" />
          <Search />
          <input
            type="search"
            placeholder={tr("Search by title or path", "搜索标题或路径")}
            value={query}
            onChange={(e) => Q(e.target.value)}
          />
        </div>
        {error && !dialog && <div role="alert">{error}</div>}
        {!items.length && (
          <div className="wa-blank">
            <FileText size={32} />
            {query
              ? tr("No matching manuscripts", "没有匹配的稿件")
              : state === "active"
                ? tr(
                    "Create a manuscript or drop a ZIP, Word or Markdown file here.",
                    "新建稿件，或将 ZIP、Word、Markdown 文件拖到这里。",
                  )
                : tr("No manuscripts", "暂无稿件")}
          </div>
        )}
        {items.map((o) => (
          <div className="wa-row wa-entry" key={o.id}>
            <button
              className="wa-grow"
              onClick={() => open({ ...o, kind: "manuscript" })}
            >
              <FileText />
              <span>
                <strong>{o.title}</strong>
                <small title={o.folder}>{o.folder}</small>
              </span>
            </button>
            <small>{time(o.updated)}</small>
            <button
              title={tr("Rename", "重命名")}
              onClick={(e) =>
                editTitle({
                  anchor: atButton(e.currentTarget),
                  value: o.title,
                  path: o.folder,
                  label: t("重命名稿件"),
                  save: (title) => mode(o.id, { op: "title", title }),
                })
              }
            >
              <Pencil />
            </button>
            <button
              title={tr("Duplicate", "复制稿件")}
              onClick={() =>
                M({
                  copy: o.id,
                  title: o.title + " " + tr("copy", "副本"),
                  research: [],
                })
              }
            >
              <Copy />
            </button>
            {state === "active" ? (
              <button
                title={tr("Archive", "归档")}
                onClick={() => mode(o.id, { op: "state", state: "archived" })}
              >
                <Archive />
              </button>
            ) : (
              <button
                title={tr("Restore", "恢复")}
                onClick={() => mode(o.id, { op: "state", state: "active" })}
              >
                <RotateCcw />
              </button>
            )}
            {state !== "trash" && (
              <button
                title={tr("Move to trash", "移到回收站")}
                onClick={() => mode(o.id, { op: "state", state: "trash" })}
              >
                <Trash2 />
              </button>
            )}
          </div>
        ))}
      </div>
      {dialog && (
        <div className="wa-floating-form">
          <form
            {...floating.frame}
            aria-label={dialogTitle}
            role="dialog"
            className="wa-form"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const { file, ...opts } = dialog;
                await create({
                  ...opts,
                  ...(file && {
                    filename: file.name,
                    data: await fileData(file),
                  }),
                });
              });
            }}
          >
            <div className="wa-row" {...floating.handle}>
              <h2 className="wa-grow">{dialogTitle}</h2>
              {floating.button}
              <button
                disabled={busy}
                type="button"
                aria-label={tr("Close", "关闭")}
                onClick={() => M(null)}
              >
                <X />
              </button>
            </div>
            <label>
              {tr("Title", "标题")}
              <input
                required
                autoFocus
                value={dialog.title}
                onChange={(e) => M({ ...dialog, title: e.target.value })}
              />
            </label>
            {dialog.invite !== undefined ? (
              <>
                <label>
                  {tr("Invitation link", "邀请链接")}
                  <input
                    type="password"
                    required
                    value={dialog.invite}
                    onChange={(e) => M({ ...dialog, invite: e.target.value })}
                  />
                </label>
                <label>
                  {tr("Your display name", "你的显示名称")}
                  <input
                    required
                    value={dialog.name}
                    onChange={(e) => M({ ...dialog, name: e.target.value })}
                  />
                </label>
                <small>
                  {tr(
                    "Only join trusted relays. Manuscript files will be saved in a new local folder.",
                    "请确认同步服务可信，稿件会保存到新的本地文件夹。",
                  )}
                </small>
              </>
            ) : dialog.file ? (
              <small>{dialog.file.name}</small>
            ) : (
              !dialog.copy && (
                <label>
                  {tr("Template", "模板")}
                  <select
                    value={dialog.template}
                    onChange={(e) => M({ ...dialog, template: e.target.value })}
                  >
                    <option value="blank">
                      {tr("Blank article", "空白文章")}
                    </option>
                    <option value="journal">
                      {tr("Journal article", "期刊论文")}
                    </option>
                    <option value="thesis">{tr("Thesis", "学位论文")}</option>
                    <option value="chinese">
                      {tr("Chinese article · XeLaTeX", "中文文章 · XeLaTeX")}
                    </option>
                  </select>
                </label>
              )
            )}
            <button
              type="button"
              onClick={() =>
                run(async () => {
                  const f = await api("writing/choose-parent", "POST", {});
                  if (!f.cancelled)
                    M({
                      ...dialog,
                      folder_token: f.folder_token,
                      folder: f.path || f.title,
                    });
                })
              }
            >
              <FolderInput />
              {tr("Choose parent folder…", "选择上级文件夹…")}
            </button>
            <small className="wa-location">
              {dialog.folder
                ? join(dialog.folder, dialog.title.trim())
                : tr("In Atlas by default", "默认保存在 Atlas 中")}
            </small>
            {dialog.invite === undefined &&
              !dialog.copy &&
              data.research.length > 0 && (
                <details>
                  <summary>
                    {tr("Link research", "关联课题")} · {dialog.research.length}
                  </summary>
                  {data.research.map((r) => (
                    <label key={r.id} className="wa-check">
                      <input
                        type="checkbox"
                        checked={dialog.research.includes(r.id)}
                        onChange={(e) =>
                          M({
                            ...dialog,
                            research: e.target.checked
                              ? [...dialog.research, r.id]
                              : dialog.research.filter((i) => i !== r.id),
                          })
                        }
                      />
                      {r.title}
                    </label>
                  ))}
                </details>
              )}
            {error && <div role="alert">{error}</div>}
            <div className="wa-row">
              <div className="wa-grow" />
              <button type="button" onClick={() => M(null)}>
                {tr("Cancel", "取消")}
              </button>
              <button disabled={busy} className="wa-primary">
                {busy ? "…" : tr("Create", "创建")}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function ColumnDivider({
  label,
  value,
  min,
  max,
  reset,
  resize,
  stacked = false,
}) {
  const position = (e: React.PointerEvent) => (stacked ? e.clientY : e.clientX);
  const prev = stacked ? "ArrowUp" : "ArrowLeft",
    next = stacked ? "ArrowDown" : "ArrowRight";
  const drag = useRef<{ x: number; start: number }>(undefined);
  const set = (position) => resize(Math.min(max, Math.max(min, position)));
  return (
    <div
      className="wa-divider"
      role="separator"
      aria-orientation={stacked ? "horizontal" : "vertical"}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      tabIndex={0}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        if (e.key === prev || e.key === next) {
          e.preventDefault();
          set(value + (e.key === next ? 16 : -16));
        } else if (e.key === "Enter") reset();
      }}
      onPointerDown={(e) => {
        if (!canStartDrag(e)) return;
        e.preventDefault();
        drag.current = { x: position(e), start: value };
        if (e.nativeEvent.isTrusted) e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d && (!e.nativeEvent.isTrusted || e.currentTarget.hasPointerCapture(e.pointerId)))
          set(d.start + position(e) - d.x);
      }}
      onLostPointerCapture={() => (drag.current = undefined)}
    />
  );
}

async function listManuscripts(signal: AbortSignal): Promise<Row[]> {
  const { items } = await api("writing", "GET", undefined, signal);
  return items.filter((item: Row) => item.state === "active");
}

function Workspace({
  headerHost,
  read = api,
  permissions,
  open: openObject,
  project,
  back,
  ask,
  assistant,
  showAssistant,
  onFile,
  rev,
}) {
  const desk = useDesk();
  const mid = project.id,
    path = "writing/" + mid,
    prefKey = "wa-v1-" + mid;
  const [s, S] = useState<any>(),
    [error, E] = useState(""),
    [status, Status] = useState(""),
    [dirty, Dirty] = useState(false);
  const workspaceKey = prefKey + "-workspace";
  const [layout, setLayout] = useState(() => readWritingLayout(workspaceKey));
  const [showSource, setShowSource] = useState<Record<string, boolean>>({});
  const [lastFile, rememberFile] = useState(
    () =>
      JSON.parse(localStorage.getItem(prefKey + "-tabs") || "{}").current || "",
  );
  const [titles, setTitles] = useState<Record<string, string>>(() =>
    JSON.parse(localStorage.getItem(workspaceKey + "-papers") || "{}"),
  );
  const activePath = panePath(layout);
  const filePaths = layout.tabs.map((t) => t.path).filter(fileTab);
  const visible = layout.panes.map((p) => panePath(layout, p));
  const candidates = [lastFile, ...visible, ...filePaths].filter((x) =>
    filePaths.includes(x),
  );
  const current = fileTab(activePath)
    ? activePath
    : candidates.find((x) => isTeX(pathFor(s || { files: {} }, x) || "")) ||
      candidates[0] ||
      "";
  const slotId = layout.panes[layout.active].id;
  const [pickedTeX, pickTeX] = useState("");
  React.useLayoutEffect(() => pickTeX(""), [activePath, slotId]);
  const lastSlots = useRef(new Map<string, string>());
  const previousSlot = lastSlots.current.get(current);
  const fileSlot = fileTab(activePath)
    ? slotId
    : layout.panes.find(
        (p) => p.id === previousSlot && panePath(layout, p) === current,
      )?.id ||
      layout.panes[visible.indexOf(current)]?.id ||
      slotId;
  const editors = useRef(new Map<string, { current: any; viewport: MarkdownViewport }>());
  function viewRef(id: string) {
    if (!editors.current.has(id)) editors.current.set(id, { current: null, viewport: new MarkdownViewport() });
    return editors.current.get(id);
  }
  const cm = viewRef(fileSlot);
  const [positions, setPositions] = useState(
    () =>
      JSON.parse(localStorage.getItem(prefKey + "-tabs") || "{}").positions ||
      {},
  );
  function positionFor(id: string, slot: string) {
    return positions[slot + ":" + id] || positions[id] || { start: 0, end: 0 };
  }
  const selection = positionFor(current, fileSlot);
  function rememberPosition(
    id: string,
    slot: string,
    pos: { start: number; end: number },
  ) {
    if (!id) return;
    setPositions((old) => {
      const prev = old[slot + ":" + id];
      if (prev?.start === pos.start && prev.end === pos.end) return old;
      return { ...old, [slot + ":" + id]: pos, [id]: pos };
    });
  }
  const Sel = (pos) => rememberPosition(current, fileSlot, pos);
  const [panel, A] = useState(""),
    [near, setNear] = useState<ReturnType<typeof atButton> | null>(null),
    [menu, M] = useState("");
  const [prefs, P] = useState(() => {
    const saved = JSON.parse(localStorage.getItem(prefKey) || "{}");
    return {
      size: 14,
      theme: "atlas",
      whole: false,
      keys: "default",
      spell: false,
      lang: "en",
      left: 200,
      split: 50,
      auto: false,
      visual: false,
      ...saved,
      arrangement: ["columns", "rows"].includes(saved.arrangement)
        ? saved.arrangement
        : "auto",
      // The old narrow layout persisted a single pane even after widening.
      tree: saved.splitLayout ? saved.tree : true,
      view: saved.splitLayout ? saved.view : "both",
      splitLayout: true,
    };
  });
  const [destination, jumpTo] = useState<any>(),
    [width, setWidth] = useState(0),
    [fileDrawer, setFileDrawer] = useState(false),
    [marker, setMarker] = useState<{
      slot: string;
      style: React.CSSProperties;
    } | null>(null),
    [selected, U] = useState<string[]>([]);
  const [conflict, C] = useState<any>(),
    [peers, V] = useState([]),
    [shared, Share] = useState<any>({});
  const root = useRef<HTMLDivElement>(null),
    upload = useRef<HTMLInputElement>(null),
    dest = useRef("");
  const state = useRef<any>(null),
    drafts = useRef<any>({}),
    pending = useRef(Promise.resolve()),
    alive = useRef(true),
    serial = useRef(0),
    auto = useRef(false);
  const paneMenu = useWritingPaneMenu(root, layout, setLayout);
  const name = pathFor(s || { files: {} }, current) || "",
    source = s?.texts[name] ?? "",
    target = s?.targets.find((t) => t.id === s.active);
  const pdf = s?.builds.pdf,
    latest = s?.builds.latest,
    running = ["running", "queued"].includes(latest?.status);
  const requestedBuild = useRef("");
  const prepareTarget = useRef<null | (() => Promise<any> | undefined)>(null);
  const compiledId = pdf && (pdf.resource || s.files[pdf.entry]?.id);
  const compiledName = compiledId && pathFor(s, compiledId);
  React.useLayoutEffect(() => {
    if (!s) return;
    const source = compiledName && isTeX(compiledName) ? compiledId : "";
    const justBuilt = !!pdf && requestedBuild.current === pdf.id;
    if (justBuilt) requestedBuild.current = "";
    setLayout((old) => {
      const paired = pairTexTabs(
        old,
        source,
        preview,
        base(compiledName),
        justBuilt,
      );
      // Only an explicit build may add a pane. Keep the chapter, focus and
      // any user-arranged splits in place when compiling a multi-file project.
      if (
        !justBuilt ||
        prefs.view !== "both" ||
        paired.panes.length !== 1 ||
        !fileTab(panePath(paired)) ||
        !paired.tabs.some((t) => t.path === preview)
      )
        return paired;
      return arrange(paired, "both", panePath(paired));
    });
  }, [!!s, pdf?.id, compiledId, compiledName]);
  const { titlePopup, editTitle, renameActions } = useNameEditor();
  const [treeAction, editTree] = useState<any>();
  const catalogNode = activePath.startsWith(folderPrefix)
    ? activePath.slice(folderPrefix.length)
    : "";
  const paperActive = activePath.startsWith(paperPrefix);
  const editor = !!current && visible.includes(current);
  const both = visible.includes(preview) && visible.some(fileTab);
  const displayMode = both
    ? "both"
    : visible.includes(preview)
      ? "pdf"
      : visible.some(fileTab)
        ? "source"
        : "";
  function openPaper(row: Row, side = false, slot?: number) {
    setTitles((old) => ({ ...old, [row.id]: row.title }));
    setLayout((old) => openFile(slot == null ? old : { ...old, active: slot }, paperPrefix + row.id, side));
  }
  const catalog = useProjectCatalog(
    s ? mid : "",
    rev +
      ":" +
      s?.literature_revision +
      ":" +
      s?.literature_folders?.map((n) => n.id).join(","),
    () => queue(refresh),
    E,
  );
  function viewFolder(n, side = false) {
    setLayout((old) => openFile(old, folderPrefix + n.id, side));
    A("");
    M("");
    setFileDrawer(false);
  }
  const [choosing, setChoosing] = useState(false);
  async function chooseLocal(create: boolean, button?: HTMLElement) {
    if (choosing) return;
    setChoosing(true);
    try {
      const f = await api(
        create
          ? "writing/choose-parent"
          : "research-space/choose-folder?manuscript=" +
              encodeURIComponent(mid),
        "POST",
        {},
      );
      if (f.cancelled) return;
      const proceed = async (title: string) => {
        await flush();
        const project = await api("writing", "PUT", {
          folder_token: f.folder_token,
          title,
          open: !create,
        });
        openObject(project);
      };
      if (create)
        editTitle({
          anchor: atButton(button),
          parent: f.path,
          label: tr("New project folder", "新建项目文件夹"),
          save: proceed,
        });
      else await proceed("");
    } catch (err) {
      E(err.message);
    } finally {
      setChoosing(false);
    }
  }
  function citePaper(item) {
    if (!isTeX(name)) {
      E(
        tr(
          "Open a TeX file before inserting a citation.",
          "请先打开 TeX 文件再插入引用。",
        ),
      );
      return;
    }
    const bib =
      Object.keys(s.files).find((n) => n.endsWith(".bib")) || "references.bib";
    run({ op: "bind", work: item.id, filename: bib }, (result) => {
      insert("\\cite{" + result.result.key + "}");
    });
  }
  const isVisual = prefs.visual && /\.tex$/i.test(name);
  useEditorBuffer(
    "writing",
    mid,
    name,
    dirty && drafts.current[name] ? source : undefined,
  );
  const narrow = width < 850;
  const floatingTree = width < 600;
  const treeOpen = desk.focusPanels ? !!desk.focusPanels.directory : floatingTree ? fileDrawer : prefs.tree;
  const setTree = (visible: boolean) => {
    if (desk.focusPanels) return desk.revealPanel("directory", visible);
    if (floatingTree) {
      setFileDrawer(visible);
      if (visible) A("");
    } else configure({ tree: visible });
  };
  function configure(patch) {
    if (patch.view)
      setLayout((old) =>
        arrange(old, patch.view, current || target?.resource || ""),
      );
    P((old) => {
      const x = { ...old, ...patch };
      localStorage.setItem(prefKey, JSON.stringify(x));
      return x;
    });
  }
  const raw = (payload) => api(path, "PUT", payload);
  const inspect = (kind, q = "", other = "") =>
    api(path + "/inspect?" + new URLSearchParams({ kind, q, other }));
  const url = (n) =>
    "/api/v1/" +
    path +
    "/file?name=" +
    encodeURIComponent(n) +
    "&rev=" +
    (s?.files[n]?.rev || s?.builds.latest?.id || "");
  const figureUrl = (n: string) => {
    const local = join(target?.cwd || "", n);
    return url(s.files[local] ? local : n);
  };
  const errorOut = (e) => {
    E(String(e?.message || e));
    Status("");
  };
  const pollSnapshot = useRef("");
  function update(next) {
    if (!alive.current) return;
    if (next.unchanged) {
      if (state.current?.head !== next.head || next.same_snapshot) return;
      pollSnapshot.current = next.snapshot || "";
      if (
        [
          "builds",
          "tree",
          "literature_revision",
          "literature_folders",
          "unresolved_keys",
          "ai_scope",
          "ai_read_only",
        ].every(
          (k) => JSON.stringify(next[k]) === JSON.stringify(state.current[k]),
        )
      )
        return;
      const { unchanged, snapshot, ...delta } = next;
      next = { ...state.current, ...delta };
    } else pollSnapshot.current = "";
    for (const [n, d] of Object.entries<any>(drafts.current))
      next.texts[n] = d.text;
    const previousPdf = state.current?.builds.pdf?.path;
    const activePdf = next.builds.pdf?.path;
    state.current = next;
    S(next);
    setLayout((old) => {
      if (previousPdf !== activePdf) {
        const rebind = (id?: string) =>
          previousPdf && id === preview ? buildPrefix + previousPdf :
          activePdf && id === buildPrefix + activePdf ? preview : id;
        old = { ...old, tabs: old.tabs.map(tab => ({...tab, path: rebind(tab.path)!, texPeer: rebind(tab.texPeer)})) };
      }
      return validFiles(old, next);
    });
  }
  async function refresh() {
    const ticket = ++serial.current;
    const next = await read(path + "?since=" + (state.current?.head || "") + "&known=" + pollSnapshot.current);
    if (!alive.current || ticket !== serial.current) return;
    const first = !state.current;
    if (first) {
      const recovery = sessionStorage.getItem(prefKey + "-draft");
      if (recovery) {
        drafts.current = JSON.parse(recovery);
        Dirty(true);
      }
      const draft = next.files[Object.keys(drafts.current)[0]]?.id;
      setLayout(restoreWriting(prefKey, next, prefs.view, draft));
    }
    update(next);
  }
  const queue = (fn) => {
    const task = pending.current.then(fn);
    pending.current = task.catch(errorOut);
    return task;
  };
  const persist = () => {
    Dirty(!!Object.keys(drafts.current).length);
    try {
      if (Object.keys(drafts.current).length)
        sessionStorage.setItem(
          prefKey + "-draft",
          JSON.stringify(drafts.current),
        );
      else sessionStorage.removeItem(prefKey + "-draft");
    } catch {
      E(
        tr(
          "Browser recovery storage full. Save before leaving.",
          "浏览器恢复空间已满，请在离开前保存。",
        ),
      );
    }
  };
  async function save() {
    while (Object.keys(drafts.current).length) {
      const batch = { ...drafts.current };
      serial.current++;
      try {
        const next = await raw({
          op: "save",
          edits: Object.values(batch),
          origin: Object.values<any>(batch)[0].origin,
        });
        for (const [n, d] of Object.entries<any>(batch)) {
          if (drafts.current[n] === d) delete drafts.current[n];
          else if (drafts.current[n] && next.texts[n] === d.text)
            drafts.current[n] = {
              ...drafts.current[n],
              rev: next.files[n].rev,
              resolved_against: undefined,
            };
        }
        persist();
        update(next);
        auto.current = true;
      } catch (e) {
        if (e.status === 409)
          C({ data: e.data, batch, merged: e.data?.context?.proposed });
        throw e;
      }
    }
  }
  const flush = () => queue(save);
  const run = async (p, after?: any, propagate = false) =>
    queue(async () => {
      const dirtyNames = p.op === "tree" ? Object.keys(drafts.current) : [];
      await save();
      if (dirtyNames.length && p.items) {
        p = {
          ...p,
          items: p.items.map((item) =>
            dirtyNames.some(
              (name) => name === item.path || name.startsWith(item.path + "/"),
            )
              ? { ...item, stamp: state.current.tree.stamps[item.path] }
              : item,
          ),
        };
      }
      serial.current++;
      const next = await raw({ head: state.current.head, ...p });
      if (next?.texts) update(next);
      after?.(next);
      return next;
    }).catch((error) => {
      if (propagate) throw error;
      return null;
    });
  const renameProject: RenameTitle = (anchor) =>
    editTitle({
      anchor,
      label: t("重命名稿件"),
      value: s.title,
      path: s.folder,
      save: async (title) => {
        await run({ op: "title", title }, undefined, true);
        permissions.refresh();
      },
    });
  function editText(n, text, origin = isVisual ? "visual" : "code") {
    const prev = state.current,
      ref = prev.files[n];
    if (!ref || prev.texts[n] === text) return;
    drafts.current[n] = {
      ...(drafts.current[n] || { name: n, id: ref.id, rev: ref.rev }),
      text,
      origin,
    };
    const next = { ...prev, texts: { ...prev.texts, [n]: text } };
    state.current = next;
    S(next);
    persist();
  }
  const [linkFocus,setLinkFocus] = useState<{id:string;page:number}|null>(null);
  useEffect(() => {
    if (linkFocus && linkFocus.id !== activePath) setLinkFocus(null);
  }, [activePath, linkFocus]);
  useEffect(() => listenForFile("writing", mid, ({relative, page}) => {
    const snap = state.current;
    if (!snap) return false;
    const id = snap.builds.pdf?.path === relative ? preview :
      snap.builds.output_ids?.[relative] ? buildPrefix + relative :
      snap.files[relative]?.id || (snap.builds.outputs.includes(relative) ? buildPrefix + relative : "");
    if (!id) return false;
    setLayout(old => {
      const side = old.panes.length === 1 && isPdfFile(relative) && isTeX(pathFor(snap, panePath(old)) || "");
      return side ? openFile(old,id,true) : focusOrOpenFile(old,id);
    });
    U([relative]);
    setFileDrawer(false);
    jumpTo(null);
    setLinkFocus(page ? {id,page} : null);
    return true;
  }), [mid]);
  function open(n, from?, to?, side = false) {
    const id = state.current?.files[n]?.id;
    if (!id) {
      if (state.current?.builds.outputs.includes(n)) {
        setLayout((old) => openFile(old, buildPrefix + n, side));
        U([n]);
        setFileDrawer(false);
      }
      return;
    }
    setLayout((old) => openFile(old, id, side));
    U([n]);
    if (from != null) {
      rememberPosition(id, slotId, { start: from, end: to ?? from });
      jumpTo({ id, slot: slotId, from, to });
    } else jumpTo(null);
    setFileDrawer(false);
  }
  const J = (pos) => jumpTo({ ...pos, id: current, slot: fileSlot });
  function cursor(start, end, _text?) {
    Sel({ start, end });
  }
  function insert(prefix, after = "", replacement?) {
    if (
      !name ||
      state.current.files[name]?.id !== current ||
      state.current.texts[name] === undefined
    ) {
      E(tr("Open a text file first.", "请先打开一个文本文件。"));
      return;
    }
    const value = state.current.texts[name];
    const start = Math.min(selection.start, value.length),
      end = Math.min(selection.end, value.length);
    const selected = value.slice(start, end);
    const str = prefix + (replacement ?? (after ? selected : "")) + after;
    const pos = start + str.length - (selected ? 0 : after.length);
    // A bibliography update can finish after the user switches tabs.
    // Keep the edit in its original file and leave the other caret alone.
    const active = presence.current.resource === current;
    const view =
      active &&
      cm.current?.dom?.closest("[data-file-id]")?.dataset.fileId === current
        ? cm.current
        : null;
    if (
      !isVisual &&
      view?.dom?.isConnected &&
      view.state.doc.toString() === value
    ) {
      view.dispatch({
        changes: { from: start, to: end, insert: str },
        selection: { anchor: pos },
        scrollIntoView: true,
      });
      if (presence.current.focused === current) view.focus();
      return;
    }
    editText(name, value.slice(0, start) + str + value.slice(end));
    if (!active) return;
    Sel({ start: pos, end: pos });
    J({ from: pos });
  }
  const fileFind = useFileFind(layout, s, positionFor, viewRef, editText);
  const findLabel = tr("Find & replace", "查找与替换");
  function findInFile(id: string, slot: string) {
    A("");
    M("");
    setFileDrawer(false);
    fileFind.open(id, slot);
  }
  function toggle(k, trigger?: HTMLElement) {
    if (k === "search") fileFind.dismiss();
    setNear(trigger ? atButton(trigger) : null);
    M("");
    if (k === "tree") {
      A("");
      setTree(true);
      return;
    }
    setFileDrawer(false);
    A((q) => (q === k ? "" : k));
  }
  const build = async (clean = false, manual = true, entry = name) => {
    if (s && !s.builds.output_ids) {
      E(
        tr(
          "Reload the Atlas service before compiling. This server predates project-folder builds.",
          "当前服务版本过旧，请先重载 Atlas 服务，再在项目文件夹中编译。",
        ),
      );
      return;
    }
    if (prepareTarget.current && (!manual || !(await prepareTarget.current()))) return;
    auto.current = false;
    return run({ op: "build", clean, entry: isTeX(entry) ? entry : undefined }, (next) => {
      auto.current = false;
      if (manual) requestedBuild.current = next.result?.id || "";
    });
  };
  const sync = useWritingSync({
    mid,
    layout,
    setLayout,
    manuscript: s,
    dirty,
    request: raw,
    preferred: fileSlot,
    reveal: U,
  });
  const askAI = (text) => {
    A("");
    M("");
    ask(text);
  };
  async function exportFile(kind, verify = false, version = "") {
    try {
      await flush();
      Status(tr("Preparing download…", "正在准备下载…"));
      const result = await api(path + "/export", "PUT", {
        kind,
        verify,
        version,
      });
      download(
        s.title + (verify ? "-submission" : "") + "." + kind,
        result.data,
      );
      Status(result.report || tr("Download ready", "下载已就绪"));
    } catch (e) {
      errorOut(e);
    }
  }
  function insertFigures(
    list: (File | string)[],
    file = name,
    position?: number,
  ) {
    if (!list.length) return;
    const initial = state.current;
    const ref = initial.files[file];
    if (!ref || !isTeX(file) || initial.texts[file] === undefined) {
      errorOut(
        tr("Drop the image into a TeX file.", "请把图片拖到 TeX 正文中。"),
      );
      return;
    }
    const point =
      position ??
      (isVisual
        ? selection.start
        : sourceOffset(initial.texts[file], selection.start));
    const active = initial.active;
    queue(async () => {
      E("");
      Status(tr("Inserting figures…", "正在插入图片…"));
      const items = await figureItems(list, url);
      await save();
      const before = state.current;
      if (before.active !== active || before.files[file]?.id !== ref.id)
        throw new Error(
          tr(
            "The file or target changed. Drop again.",
            "文件或编译目标已变化，请重新拖入。",
          ),
        );
      const text = before.texts[file];
      const offset = toPoint(text, mapOffset(initial.texts[file], text, point));
      serial.current++;
      const next = await raw({
        op: "figures",
        head: before.head,
        resource: ref.id,
        name: file,
        offset,
        items,
      });
      if (!alive.current) return;
      // The request may have been converting a large image while the user
      // typed or switched tabs. Rebase insertions only onto the captured file.
      const { changes, figures } = next.result;
      const local = state.current.texts[file];
      const edits = changes.map((change) => ({
        from: mapOffset(text, local, toUnit(text, change.at)),
        insert: change.text,
      }));
      let updated = local;
      for (const edit of [...edits].reverse())
        updated =
          updated.slice(0, edit.from) + edit.insert + updated.slice(edit.from);
      const draft = drafts.current[file];
      if (draft) {
        drafts.current[file] = {
          ...draft,
          rev: next.files[file].rev,
          text: updated,
        };
        persist();
      }
      update(next);
      auto.current = true;
      Status("");
      U(figures.map((f) => f.path));
      A((old) => (old === "figures" ? "" : old));
      if (presence.current.focused !== ref.id || !editor) return;
      const view = cm.current;
      const from =
        edits.at(-1).from +
        edits.slice(0, -1).reduce((n, e) => n + e.insert.length, 0);
      const start = updated.indexOf("Caption", from);
      if (
        !draft &&
        view?.dom.isConnected &&
        view.state.doc.toString() === local.replace(/\r\n/g, "\n")
      ) {
        const unit = (text: string, at: number) =>
          text.slice(0, at).replace(/\r\n/g, "\n").length;
        const anchor = unit(updated, start);
        view.dispatch({
          changes: edits.map((e) => ({
            from: unit(local, e.from),
            insert: e.insert.replace(/\r\n/g, "\n"),
          })),
          selection: { anchor, head: anchor + 7 },
          scrollIntoView: true,
          userEvent: "input.drop",
        });
        view.focus();
      } else if (!draft && start >= 0) {
        Sel({ start, end: start + 7 });
        J({ from: start, to: start + 7 });
      }
    }).catch(() => {});
  }
  async function files(list: File[], folder = "", destination = {}) {
    if (!list.length) return;
    try {
      const items = await Promise.all(
        list.map(async (f) => ({
          name: join(folder, f.name),
          data: await fileData(f),
        })),
      );
      await run({ op: "upload", items, ...destination }, (next) =>
        U(next.result?.paths ?? items.map((f) => f.name)),
      );
    } catch (e) {
      errorOut(e);
    }
  }
  const chooseFiles = (folder) => {
    dest.current = folder;
    upload.current.click();
  };
  // A fast restore can finish before the first ResizeObserver delivery.
  // Measure the actual grid (including the AI dock) before painting the tree.
  React.useLayoutEffect(() => {
    if (!s || !root.current) return;
    const el = root.current;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [!!s]);
  useEffect(() => {
    alive.current = true;
    refresh().catch(errorOut);
    inspect("share").then(Share).catch(errorOut);
    const warn = (e) => {
      if (Object.keys(drafts.current).length) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    (window as any).__atlasSave = flush;
    return () => {
      alive.current = false;
      window.removeEventListener("beforeunload", warn);
      delete (window as any).__atlasSave;
      onFile(null);
    };
  }, []);
  useEffect(() => {
    if (!s) return;
    localStorage.setItem(workspaceKey, JSON.stringify(layout));
    const ids = new Set(layout.panes.map((p) => p.id));
    for (const [id, ref] of editors.current) {
      if (!ids.has(id)) editors.current.delete(id);
      else if (!ref.current?.dom?.isConnected) ref.current = null;
    }
    for (const [file, id] of lastSlots.current)
      if (!ids.has(id)) lastSlots.current.delete(file);
    if (fileTab(activePath)) {
      rememberFile(activePath);
      lastSlots.current.set(activePath, slotId);
    }
  }, [layout, s?.head]);
  useEffect(() => {
    if (!s) return;
    localStorage.setItem(
      prefKey + "-tabs",
      JSON.stringify({ tabs: filePaths, current, positions }),
    );
    const keep = Object.fromEntries(
      Object.entries(titles).filter(([id]) =>
        layout.tabs.some((t) => t.path === paperPrefix + id),
      ),
    );
    localStorage.setItem(workspaceKey + "-papers", JSON.stringify(keep));
  }, [layout, positions, titles, current, s?.head]);
  const writingSelection = React.useMemo(() => {
    const start = toPoint(source, selection.start);
    return { start, end: selection.end === selection.start ? start : toPoint(source, selection.end) };
  }, [source, selection.start, selection.end]);
  useEffect(() => {
    if (!s || paperActive) return;
    if (!fileTab(activePath)) {
      onFile(null);
      return;
    }
    onFile({
      owner: mid,
      name,
      writing: writingSelection,
    });
  }, [name, selection.start, selection.end, source, activePath, slotId]);
  useEffect(() => {
    if (!s || dirty || conflict) return;
    let live = true;
    const stop = visiblePoll(
      () => queue(() => live && !document.hidden ? refresh() : undefined).catch(() => {}),
      running ? 850 : 4000,
    );
    return () => { live = false; stop(); };
  }, [!!s, running, dirty, conflict]);
  useEffect(() => {
    if (!s || conflict) return;
    const timer = setTimeout(
      () => {
        if (dirty) flush().catch(() => {});
        else if (prefs.auto && auto.current) build(false, false);
      },
      dirty ? 680 : 1100,
    );
    return () => clearTimeout(timer);
  }, [s?.texts, dirty, prefs.auto, conflict, panel === "build"]);
  // The menu can be in the app header, outside the editor's DOM subtree.
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element).closest(".wa-menu")) M("");
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [menu]);
  useEffect(() => {
    if (!floatingTree || assistant) setFileDrawer(false);
  }, [floatingTree, assistant]);
  useEffect(() => {
    const handler = (e) => {
      if (e.key === "Escape") {
        // A double-click in the PDF text layer can leave focus on the document.
        if (e.target === document.body || e.target === document) sync.dismiss();
        if (menu) M("");
        else if (panel) A("");
        else if (fileFind.slot === slotId) fileFind.close();
        else if (fileDrawer) setFileDrawer(false);
        return;
      }
      if (!e.metaKey && !e.ctrlKey) return;
      const key = e.key.toLowerCase();
      if (key === "s") {
        e.preventDefault();
        flush().catch(() => {});
      }
      if (key === "enter") {
        e.preventDefault();
        build();
      }
      if (key === "p" || (key === "f" && e.shiftKey)) {
        e.preventDefault();
        toggle(key === "p" ? "commands" : "search");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });
  const presence = useRef<any>({});
  presence.current = {
    resource: current,
    focused: activePath,
    ...writingSelection,
  };
  const syncBusy = useRef(false);
  async function syncShare() {
    if (
      syncBusy.current ||
      !shared.room ||
      conflict ||
      Object.keys(drafts.current).length
    )
      return;
    syncBusy.current = true;
    try {
      const r = await raw({
        op: "share",
        action: "sync",
        cursor: {
          resource: presence.current.resource,
          start: presence.current.start,
          end: presence.current.end,
        },
      });
      V(r.peers || []);
      Share((old) => ({ ...old, ...r, error: "" }));
      if (r.changed) await queue(refresh);
    } catch (e) {
      Share((old) => ({ ...old, error: e.message }));
    } finally {
      syncBusy.current = false;
    }
  }
  useEffect(() => {
    if (!shared.room) return;
    const id = setInterval(syncShare, 2200);
    return () => clearInterval(id);
  }, [shared.room, conflict]);
  if (!s)
    return (
      <div ref={root} className="wa-desk wa-blank" data-opening={!error}>
        {error || tr("Opening manuscript…", "正在打开稿件…")}
        <button onClick={back}>
          <ArrowLeft />
          {tr("Manuscripts", "稿件")}
        </button>
      </div>
    );

  const aux = {
    s,
    mid,
    path,
    raw,
    inspect,
    open,
    name,
    source,
    cursor,
    selection,
    prefs,
    configure,
    insert,
    editText,
    run,
    flush,
    build,
    prepareTarget,
    url,
    insertFigures,
    askAI,
    errorOut,
    exportFile,
    shared,
    Share,
    peers,
    syncShare,
    toggle,
    latest,
  };
  const menus = {
    file: [
      [tr("New file", "新建文件"), () => newItem(false)],
      [tr("New folder", "新建文件夹"), () => newItem(true)],
      [tr("Upload", "上传"), () => chooseFiles("")],
      [t("在文件夹中显示"), () => run({ op: "reveal", name })],
      [tr("Export & submit", "导出与投稿"), "export"],
      [tr("Connections", "连接"), "connect"],
    ],
    edit: [
      [findLabel, () => findInFile(current, fileSlot)],
      [panelTitles().search, "search"],
      [tr("Command palette", "命令面板"), "commands"],
      [tr("Preferences", "编辑偏好"), "prefs"],
      [tr("Version history", "版本历史"), "history"],
    ],
    insert: [
      [tr("Formula", "公式"), "formula"],
      [tr("Figure or table", "图片与表格"), "figures"],
      [tr("Citation", "文献引用"), "cite"],
      [tr("Cross-reference", "交叉引用"), "refs"],
    ],
    view: [
      [tr("Source + PDF", "源码与 PDF"), () => configure({ view: "both" })],
      [tr("Editor only", "仅编辑器"), () => configure({ view: "source" })],
      [tr("PDF only", "仅 PDF"), () => configure({ view: "pdf" })],
      [tr("Toggle files", "切换目录"), () => setTree(!treeOpen)],
    ],
    help: [[tr("Writing guide", "写作指南"), "help"]],
  };
  const folder =
    selected.length === 1 && (s.tree?.folders ?? s.folders).includes(selected[0])
      ? selected[0]
      : parent(selected[0] || "");
  function newItem(dir, where = folder) {
    setTree(true);
    editTree({
      kind: dir ? "folder" : "file",
      where,
      name: dir ? "" : "untitled.tex",
      paths: [],
    });
  }
  // Only the available width changes on resize. Keep the user's proportions.
  const dockTools = !!panel && !near && width >= 1180;
  const inspectorWidth = dockTools
    ? Math.min(355, Math.round(width * 0.26))
    : 0;
  const panes = width - inspectorWidth;
  const maxRail = Math.min(390, Math.max(150, panes - (both ? 490 : 360)));
  const rail =
    treeOpen && !floatingTree
      ? Math.min(maxRail, Math.max(150, prefs.left))
      : 0;
  const { stale } = sync;
  const order: string[] = (s.read_order || []).filter(
    (n) => s.texts[n] !== undefined && /\.tex$/i.test(n),
  );
  const rootFile = target && pathFor(s, target.resource);
  const picked = pickedTeX && s.texts[pickedTeX] !== undefined ? pickedTeX : "";
  // Selecting a file in the tree only previews its outline. Resolve a
  // destination from the mounted panes, never from the list of open tabs.
  const visibleTeX = (id: string) => {
    const path = fileTab(id) && pathFor(s, id);
    return path && isTeX(path) ? path : "";
  };
  const outlineName = picked || visibleTeX(activePath) ||
    (visible.includes(current) && visibleTeX(current)) ||
    visible.map(visibleTeX).find(Boolean) || "";
  const outlineFile = s.files[outlineName]?.id;
  const outlineSlot = outlineFile && (outlineFile === activePath
    ? slotId
    : layout.panes[visible.indexOf(outlineFile)]?.id);
  function jumpHeading(item: Heading) {
    if (!outlineSlot || !outlineFile) return;
    setFileDrawer(false);
    U([outlineName]);
    rememberPosition(outlineFile, outlineSlot, { start: item.from, end: item.from });
    jumpTo({ id: outlineFile, slot: outlineSlot, from: item.from });
  }
  const rootTitle = rootFile
    ? [
        tr("Open main file", "打开主文件"),
        rootFile,
        target.label !== rootFile &&
          target.label !== base(rootFile) &&
          target.label,
      ]
        .filter(Boolean)
        .join(" · ")
    : tr("Choose a main file in Build settings", "请在编译设置中选择主文件");
  function openMainFile(origin: string) {
    if (!rootFile) return;
    const id = target.resource;
    const { layout: next, slot } = counterpart(layout, origin, id, s, fileSlot);
    const active = next.panes.findIndex((p) => p.id === slot);
    setLayout(selectTab({ ...next, active }, next.panes[active].tab));
    U([rootFile]);
    setFileDrawer(false);
    if (prefs.visual && /\.tex$/i.test(rootFile)) {
      const { start, end } = positionFor(id, slot);
      jumpTo({ id, slot, from: start, to: end });
    } else {
      jumpTo(null);
      // Let a newly opened editor mount and restore its own caret and scroll.
      requestAnimationFrame(() => {
        const view = editors.current.get(slot)?.current;
        if (view?.dom.isConnected) view.focus();
      });
    }
  }
  function tabTitle(id: string) {
    if (id === preview) return outputPdfName(pdf?.entry || rootFile);
    if (id.startsWith(buildPrefix)) return base(id.slice(buildPrefix.length));
    if (id.startsWith(folderPrefix)) {
      const n = catalog.find(id.slice(folderPrefix.length));
      return n ? catalog.name(n) : t("目录");
    }
    if (id.startsWith(paperPrefix))
      return titles[id.slice(paperPrefix.length)] || t("文献");
    return base(pathFor(s, id));
  }
  function editorPane({ path: id, pane, slot, active, close }: PaneProps) {
    const linkPage = active && linkFocus?.id === id ? linkFocus : undefined;
    if (id.startsWith(buildPrefix)) {
      const file = id.slice(buildPrefix.length);
      const buildId = s.builds.output_ids?.[file];
      if (buildId) return (
        <section className="wa-pdf">
          <WritingPdf key={file} linkPage={linkPage} pdf={{id:buildId, path:file, entry:file}}
            actions={<><div className="wa-grow"/><PaneClose close={close}/></>}
            storage={prefKey + "-pdf-" + file + ":" + pane.id}
            focus={sync.mark(pane.id, id)}
            locate={(payload, hint) => sync.locate(pane.id, payload, hint, id)}
            report={errorOut} />
        </section>
      );
      return (
        <ReadOnlyFile
          linkPage={linkPage}
          mid={mid}
          key={file}
          name={file}
          url={
            url(file) +
            "&stamp=" +
            encodeURIComponent(s.tree.stamps[file] || "")
          }
          close={close}
        />
      );
    }
    if (id === preview)
      return (
        <section className="wa-pdf">
          <WritingPdf
            linkPage={linkPage}
            actions={
              <>
                <div className="wa-grow" />
                {rootFile && (
                  <button
                    className="wa-open-main"
                    title={rootTitle}
                    aria-label={rootTitle}
                    onClick={() => openMainFile(pane.id)}
                  >
                    <FileCode2 />
                    <span className="wa-ell">{base(rootFile)}</span>
                  </button>
                )}
                <PaneClose close={close} />
              </>
            }
            key={s.active}
            pdf={pdf}
            storage={
              prefKey +
              "-pdf-" +
              s.active +
              (pane.id === "0" ? "" : ":" + pane.id)
            }
            focus={sync.mark(pane.id, id)}
            locate={(payload, hint) => sync.locate(pane.id, payload, hint)}
            report={errorOut}
          />
        </section>
      );
    if (id.startsWith(folderPrefix))
      return (
        <ProjectTable
          catalog={catalog}
          readerSlot={pane.id}
          id={id.slice(folderPrefix.length)}
          close={close}
          open={(r) => openPaper(r, false, slot)}
          side={(r) => openPaper(r, true)}
          navigate={openObject}
          cite={citePaper}
          ask={ask}
        />
      );
    if (id.startsWith(paperPrefix))
      return (
        <WritingPaper
          key={id}
          paper={{ id: id.slice(paperPrefix.length), title: tabTitle(id) }}
          slot={pane.id}
          {...{ active, close, catalog, ask, onFile }}
          cite={citePaper}
          onError={E}
        />
      );
    const current = id;
    const name = pathFor(s, id) || "",
      source = s.texts[name] ?? "";
    const cm = viewRef(pane.id);
    const isVisual = prefs.visual && /\.tex$/i.test(name);
    const canEdit = !!name && s.texts[name] !== undefined;
    const fixedRoot = s.pinned_target && rootFile;
    const compileTitle = fixedRoot
      ? [tr("Compile", "编译"), rootFile, target.engine].join(" · ")
      : [tr("Compile", "编译"), name].join(" · ");
    if (name && !canEdit) {
      return <ReadOnlyFile key={name} linkPage={linkPage} mid={mid} name={name} url={url(name)} close={close} />;
    }
    const isSvg = /\.svg$/i.test(name);
    const tabular = isTableFile(name);
    const markdown = isMarkdownFile(name);
    const hasPreview = isSvg || tabular || markdown;
    const previewKey = pane.id + ":" + id;
    const showCode = (code: boolean) => {
      if (markdown && code === filePreview) cm.viewport.capture(cm.current);
      setShowSource((old) => ({ ...old, [previewKey]: code }));
      jumpTo(null);
    };
    const cursor = (start, end) =>
      rememberPosition(id, pane.id, { start, end });
    const selection = positionFor(id, pane.id);
    const jump =
      destination?.id === id && destination?.slot === pane.id
        ? destination
        : null;
    const syncMark = sync.mark(pane.id, id);
    const finding = fileFind.slot === pane.id;
    const filePreview = hasPreview && !(showSource[previewKey] ?? markdown) && !jump && !finding;
    const matches = finding ? fileFind.matches : null;
    const canAssemble = isVisual && order.length > 1 && order.includes(name);
    const whole = canAssemble && prefs.whole;
    const projectSource = isVisual
      ? (order.includes(name)
          ? order.map((n) => s.texts[n])
          : [...order.map((n) => s.texts[n]), source]
        ).join("\n")
      : "";

    return (
      <section
        className="wa-editor"
        data-file-id={id}
        onKeyDownCapture={(event) => {
          if (
            canEdit &&
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            !event.altKey &&
            event.key.toLowerCase() === "f"
          ) {
            event.preventDefault();
            event.stopPropagation();
            findInFile(id, pane.id);
          }
        }}
      >
        <div className="wa-bar wa-edit-tools" data-pane-drag>
          {canEdit && (isTeX(name) || name === rootFile) && (
            <div
              className="wa-build"
              role="group"
              aria-label={tr("Build", "构建")}
            >
              <button
                className="wa-primary"
                title={running ? tr("Stop", "停止") : compileTitle}
                aria-keyshortcuts={
                  running ? undefined : "Meta+Enter Control+Enter"
                }
                aria-label={
                  running ? tr("Stop", "停止") : tr("Compile", "编译")
                }
                onClick={() =>
                  running ? run({ op: "stop", job: latest.job }) : build(false, true, name)
                }
              >
                {running ? <Square /> : <Play />}
                <span>
                  {running ? tr("Stop", "停止") : tr("Compile", "编译")}
                </span>
                {!running && fixedRoot && rootFile !== name && (
                  <span className="wa-ell wa-build-root" translate="no">{base(rootFile)}</span>
                )}
              </button>
              {latest && <button title={tr("Build diagnostics", "编译诊断")} aria-label={tr("Build diagnostics", "编译诊断")}
                className={latest.status === "failed" ? "wa-warn" : ""}
                onClick={() => toggle("log")}><ListTree size={15} />{latest.status === "failed" && "!"}</button>}
              <button
                className="wa-build-settings"
                title={tr("Build settings", "编译设置")}
                aria-label={tr("Build settings", "编译设置")}
                aria-haspopup="dialog"
                aria-expanded={
                  panel === "build" &&
                  near?.button
                    ?.closest(".rs-pane")
                    ?.getAttribute("data-pane") === pane.id
                }
                onClick={(e) => toggle("build", e.currentTarget)}
              >
                <ChevronDown />
              </button>
            </div>
          )}
          <WritingTools label={tr("Editing tools", "编辑工具")}
            primary={<>
              <button
                className="wa-file-mode"
                title={tr("Code", "源码")}
                aria-label={tr("Code", "源码")}
                aria-pressed={!isVisual && !filePreview}
                onClick={() => hasPreview ? showCode(true) : configure({ visual: false })}
              >
                <FileCode2 /><span>{tr("Code", "源码")}</span>
              </button>
              <button
                className="wa-file-mode"
                title={hasPreview ? tr("Preview", "预览") : tr("Visual", "可视")}
                aria-label={hasPreview ? tr("Preview", "预览") : tr("Visual", "可视")}
                disabled={!hasPreview && !/\.tex$/i.test(name)}
                aria-pressed={isVisual || filePreview}
                onClick={() => hasPreview ? showCode(false) : configure({ visual: true })}
              >
                <Eye /><span>{hasPreview ? tr("Preview", "预览") : tr("Visual", "可视")}</span>
              </button>
              {canAssemble && (
                <button
                  title={tr(
                    "Edit linked files in reading order",
                    "按引用顺序编辑关联文件",
                  )}
                  aria-pressed={whole}
                  onClick={() => configure({ whole: !whole })}
                >
                  <Files />
                  <span className="wa-whole-label">
                    {tr("Whole draft", "全文")}
                  </span>
                </button>
              )}
            </>}
            trailing={
              <button
                title={findLabel}
                aria-pressed={finding}
                aria-keyshortcuts="Meta+f Control+f"
                disabled={!canEdit}
                onClick={() =>
                  finding ? fileFind.close() : findInFile(id, pane.id)
                }
              >
                <Search />
              </button>
            }
          >
            {(
              [
                ["textbf", Bold, tr("Bold", "加粗")],
                ["textit", Italic, tr("Italic", "斜体")],
                ["underline", Underline, tr("Underline", "下划线")],
              ] as any
            ).map(([cmd, I, label]) => (
              <button
                key={cmd}
                disabled={!canEdit}
                title={label}
                onClick={() => {
                  if (markdown && cmd === "textbf") insert("**", "**");
                  else if (markdown && cmd === "textit") insert("*", "*");
                  else if (markdown && cmd === "underline") insert("$\\underline{", "}$");
                  else insert("\\" + cmd + "{", "}");
                }}
              >
                <I />
              </button>
            ))}
            {[
              ["mathbb", "ℝ", tr("Blackboard bold", "黑板粗体")],
              ["mathcal", "𝒜", tr("Calligraphic", "花体")],
            ].map(([cmd, glyph, label]) => (
              <button
                key={cmd}
                disabled={!canEdit}
                title={label + " · \\" + cmd}
                onClick={() => markdown ? insert("$\\" + cmd + "{", "}$") : insert("\\ensuremath{\\" + cmd + "{", "}}")}
              >
                <span className="wa-math-key">{glyph}</span>
              </button>
            ))}
            <button
              title={panelTitles().annotate}
              disabled={!canEdit || shared.role === "viewer"}
              onClick={(e) => toggle("annotate", e.currentTarget)}
            >
              <MessageSquarePlus />
            </button>
          </WritingTools>
          <div className="wa-grow" />
          {filePreview && isSvg && <div data-image-tools="" />}
          <PaneClose close={close} />
        </div>
        {finding && fileFind.bar}
        <div
          className="wa-surface"
          onDoubleClickCapture={(event) =>
            !filePreview && sync.doubleClick(event, pane.id, name, cm.current)
          }
          key={whole ? "assembled" : current}
          onDragOverCapture={(e) => {
            if (!hasFile(e.dataTransfer)) return;
            // During dragover the browser exposes types, not the file path.
            if (
              e.dataTransfer.types.includes(projectFile) &&
              (!isTeX(name) ||
                !e.dataTransfer.types.includes(projectFile + "-figure"))
            )
              return;
            e.preventDefault();
            e.stopPropagation();
            const hit = dropLocation(e, name, s.texts, cm.current, isVisual);
            e.dataTransfer.dropEffect = hit ? "copy" : "none";
            setMarker(
              hit?.marker ? { style: hit.marker, slot: pane.id } : null,
            );
          }}
          onDragLeaveCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node))
              setMarker(null);
          }}
          onDropCapture={(e) => {
            if (!hasFile(e.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
            setMarker(null);
            const hit = dropLocation(e, name, s.texts, cm.current, isVisual);
            const existing = e.dataTransfer.getData(projectFile);
            const list = existing
              ? selected.includes(existing)
                ? selected
                : [existing]
              : Array.from(e.dataTransfer.files);
            if (hit) insertFigures(list, hit.file, hit.at);
          }}
          onPasteCapture={(e) => {
            const images = Array.from(e.clipboardData.files).filter(
              (f) =>
                f.type.startsWith("image/") ||
                f.type === "application/pdf" ||
                isFigure(f.name),
            );
            if (images.length && canEdit && isTeX(name)) {
              e.preventDefault();
              e.stopPropagation();
              insertFigures(images);
            }
          }}
        >
          {marker?.slot === pane.id && (
            <span className="wa-insert-mark" style={marker.style} />
          )}
          {filePreview && markdown ? (
            <FileMarkdown
              viewport={cm.viewport}
              path={name}
              text={source}
              imageSource={src => {
                const target = relativeFile(name, src);
                return target && s.files[target] ? url(target) : undefined;
              }}
              openFile={target => open(target)}
            />
          ) : filePreview && isSvg ? (
            <FileImage embedded name={name} url={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(source)} />
          ) : filePreview && tabular ? (
            <FileTable text={source} separator={/\.tsv$/i.test(name) ? "\t" : ","} source={() => showCode(true)} />
          ) : canEdit ? (
            whole ? (
              <div className="wa-assembled">
                {order.map((n) => (
                  <section
                    key={s.files[n].id}
                    data-manuscript-file={n}
                    onFocusCapture={() => {
                      if (n !== name) open(n, undefined);
                    }}
                    onMouseDownCapture={() => {
                      if (n !== name) open(n);
                    }}
                  >
                    <button
                      className="wa-file-section"
                      aria-pressed={n === name}
                      onClick={() => {
                        open(n);
                        configure({ whole: false });
                      }}
                    >
                      {n}
                    </button>
                    <VisualEditor
                      value={s.texts[n]}
                      edit={(v) => editText(n, v, "visual")}
                      cursor={cursor}
                      url={figureUrl}
                      jump={n === name ? jump : null}
                      sync={n === name ? syncMark : null}
                      matches={n === name ? matches : null}
                      source={projectSource}
                    />
                  </section>
                ))}
              </div>
            ) : isVisual ? (
              <VisualEditor
                value={source}
                edit={(v) => editText(name, v)}
                cursor={cursor}
                url={figureUrl}
                jump={jump}
                sync={syncMark}
                matches={matches}
                source={projectSource}
              />
            ) : (
              <SourceEditor
                path={name}
                value={source}
                edit={(v) => editText(name, v)}
                cursor={cursor}
                settings={prefs}
                texts={s.texts}
                jump={jump}
                sync={syncMark}
                matches={matches}
                restore={selection}
                viewport={markdown ? cm.viewport : undefined}
                apiRef={cm}
                peers={peers.filter((p) => p.resource === current)}
              />
            )
          ) : (
            <><ThemeBackdrop /><div className="wa-blank theme-welcome">
              <FileText />
              {tr("Double-click a file to open it.", "双击文件打开。")}
              <button onClick={() => newItem(false)}>
                <Plus />
                {tr("New file", "新建文件")}
              </button>
            </div></>
          )}
        </div>
      </section>
    );
  }
  const words =
    Object.entries<string>(s.texts)
      .filter(([n]) => order.includes(n))
      .map(([, t]) =>
        t
          .replace(/(^|[^\\])%.*$/gm, "$1")
          .replace(
            /\\(?:begin|end|cite\w*|label|eqref|ref|input|include|includegraphics|documentclass|usepackage)(?:\[[^\]]*\])?\{[^}]*\}|\\[a-z]+|\$[^$]*\$/gi,
            " ",
          ),
      )
      .join(" ")
      .match(/[\u3400-\u9fff]|[a-zA-ZÀ-ž0-9]+/g)?.length || 0;
  const projectControls = (
    <ProjectControls
      id={mid}
      title={s.title}
      icon={PenLine}
      label={tr("Switch manuscript", "切换稿件")}
      projects={listManuscripts}
      rename={renameActions(renameProject)}
      select={(id) => {
        if (id !== mid) openObject({ kind: "manuscript", id });
      }}
      actions={[
        {
          id: "new",
          icon: Plus,
          label: tr("New project folder…", "新建项目文件夹…"),
          run: ({ button }) => chooseLocal(true, button),
        },
        { id: "rename", icon: Pencil, label: t("重命名稿件") + "…", run: renameProject },
        { id: "shelf", icon: ArrowLeft, label: tr("Back to manuscripts", "返回稿件列表"), run: () => back() },
      ]}
      choosing={choosing}
      choose={() => chooseLocal(false)}
      hide={() => setTree(false)}
    >
      <ProjectLinks
        kind="writing"
        owner={mid}
        navigate={(r) =>
          r.kind === "library-folder" ? viewFolder(r) : openObject(r)
        }
        onChanged={catalog.changed}
      />
    </ProjectControls>
  );
  const toolbar = (
    <div className="wa-top wa-bar">
      <div className="wa-menubar">
        {Object.keys(menus).map((key, i) => (
          <div key={key} className="wa-menu">
            <button
              aria-expanded={menu === key}
              onClick={() => M(menu === key ? "" : key)}
            >
              {
                [
                  tr("File", "文件"),
                  tr("Edit", "编辑"),
                  tr("Insert", "插入"),
                  tr("View", "视图"),
                  tr("Help", "帮助"),
                ][i]
              }
            </button>
            {menu === key && (
              <div className="wa-fly">
                {menus[key].map(([label, action]) => (
                  <button
                    key={label}
                    onClick={(e) => {
                      M("");
                      if (typeof action === "string")
                        toggle(
                          action,
                          [
                            "formula",
                            "figures",
                            "cite",
                            "refs",
                            "prefs",
                            "commands",
                            "export",
                          ].includes(action)
                            ? e.currentTarget
                                .closest(".wa-menu")
                                .querySelector("button")
                            : undefined,
                        );
                      else
                        action(
                          e.currentTarget
                            .closest(".wa-menu")
                            .querySelector("button"),
                        );
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="wa-grow" />
      <WritingViewPicker
        view={displayMode}
        custom={!!layout.splitTree}
        arrangement={prefs.arrangement}
        show={(view) => {
          configure({ view });
          if (!dockTools) A("");
        }}
        arrange={(arrangement) => {
          // Keep the active tab and all existing panes when changing direction.
          if (layout.panes.length === 1 && displayMode)
            configure({ arrangement, view: "both" });
          else {
            if (layout.splitTree)
              setLayout((old) => ({ ...old, splitTree: undefined }));
            configure({ arrangement });
          }
        }}
      />
      <span className="wa-sep" />
      {peers.slice(0, 3).map((p) => (
        <button
          className="wa-avatar"
          title={p.name}
          key={p.id}
          onClick={() => {
            const n = pathFor(s, p.resource);
            if (n) open(n, toUnit(s.texts[n] || "", p.start));
          }}
        >
          {p.name.slice(0, 1)}
        </button>
      ))}
      {(
        [
          ["review", MessageSquare],
          ["history", History],
          ["team", Users],
          ["share", Share2],
        ] as any
      ).map(([k, Icon]) => (
        <button
          key={k}
          className={"wa-tool-" + k}
          title={panelTitles()[k]}
          aria-pressed={panel === k}
          onClick={() => toggle(k)}
        >
          <Icon />
          {k === "share" && !narrow && tr("Share", "共享")}
          {k === "review" && s.comments.some((q) => !q.resolved) && <i />}
        </button>
      ))}
      <button
        className="wa-command-toggle"
        title={tr("Commands", "命令")}
        onClick={(e) => toggle("commands", e.currentTarget)}
      >
        <ListTree />
      </button>
      <AssistantToggle
        controls="module-assistant"
        expanded={assistant}
        onClick={() => showAssistant(!assistant)}
      />
    </div>
  );
  return (
    <div
      ref={root}
      onContextMenu={paneMenu.context}
      // Keep the decorated text node alive while CodeMirror places the caret.
      onMouseDownCapture={sync.cancelPending}
      onClickCapture={sync.dismiss}
      onKeyDownCapture={(event) => {
        sync.dismiss();
        // Floating windows consume shortcuts before they reach the window handler.
        if (
          event.key === "Enter" &&
          (event.metaKey || event.ctrlKey) &&
          !event.nativeEvent.isComposing &&
          (event.target as HTMLElement).closest(".wa-near-build")
        ) {
          event.preventDefault();
          event.stopPropagation();
          build();
        }
      }}
      className={"wa-desk wa-workspace" + (narrow ? " wa-narrow" : "")}
      onMouseDown={(e) => {
        const target = e.target as HTMLElement;
        if (
          fileDrawer &&
          !target.closest(".wa-tree, .wa-tree-toggle, .atlas-nearby")
        )
          setFileDrawer(false);
      }}
    >
      <input
        ref={upload}
        type="file"
        hidden
        multiple
        onChange={(e) => {
          files(Array.from(e.target.files), dest.current);
          e.target.value = "";
        }}
      />
      {headerHost && createPortal(
        <div className={"wa-desk wa-top-host" + (narrow ? " wa-narrow" : "")}>{toolbar}</div>,
        headerHost,
      )}
      <CatalogAction catalog={catalog} />
      {titlePopup}
      <AiPermissions
        {...permissions}
        root={project}
        manuscript={
          <WritingAccess
            state={s}
            change={(scope) => run({ op: "access", scope })}
          />
        }
      />
      <div className="wa-body">
        <div
          className="wa-panes"
          style={
            {
              "--wa-left": rail + "px",
              "--wa-size": prefs.size + "px",
            } as React.CSSProperties
          }
        >
          <Tree
            key={mid}
            expansionKey={workspaceKey + ":explorer:expanded"}
            selectOutline={pickTeX}
            outlinePanel={
              <WritingOutline
                name={outlineName}
                source={s.texts[outlineName] || ""}
                canJump={!!outlineSlot}
                onJump={jumpHeading}
              />
            }
            projectControls={projectControls}
            mid={mid}
            renameRoot={renameProject}
            {...{
              s,
              open,
              url,
              selected,
              U,
              folder,
              run,
              chooseFiles,
              files,
              newItem,
              treeAction,
              editTree,
              catalog,
              catalogNode,
              viewFolder,
              toggle,
            }}
            activeFile={
              activePath.startsWith(buildPrefix)
                ? activePath.slice(buildPrefix.length)
                : name
            }
            refresh={() => refresh().catch(errorOut)}
            showPdf={(side = false) => {
              setLayout((old) => openFile(old, preview, side));
              setFileDrawer(false);
            }}
            visible={treeOpen}
            floating={floatingTree}
          />
          {rail > 0 && (
            <ColumnDivider
              label={t("调整目录宽度")}
              value={rail}
              min={150}
              max={maxRail}
              resize={(left) => configure({ left })}
              reset={() => configure({ left: 200 })}
            />
          )}
          <div className="wa-center" onPointerDownCapture={() => pickTeX("")}>
            <div className="wa-tabs">
              <ResearchTabs
                layout={{ ...layout, sidebar: treeOpen }}
                showSidebar={() => setTree(true)}
                update={setLayout}
                splitControl={paneMenu.control}
                shareTarget={(id) => {
                  if (id === preview) return pdf?.id ? { kind: "build", id: pdf.id, display: pdf.path || tabTitle(id) } : undefined;
                  if (id.startsWith(paperPrefix)) return { kind: "work", id: id.slice(paperPrefix.length) };
                  const output = id.startsWith(buildPrefix);
                  const path = output ? id.slice(buildPrefix.length) : pathFor(s, id);
                  return path ? { kind: "writing", id: mid, path, output } : undefined;
                }}
                nameOf={tabTitle}
                revealLabel={t("在文件树中显示")}
                canReveal={(id) => fileTab(id) || id.startsWith(buildPrefix)}
                reveal={(id) => {
                  const name = id.startsWith(buildPrefix)
                    ? id.slice(buildPrefix.length)
                    : pathFor(s, id);
                  if (name) {
                    setTree(true);
                    U([name]);
                  }
                }}
              />
            </div>
            {!headerHost && toolbar}
            <WorkspacePanes
              chatFile={(id) => id === preview ? pdf?.path || tabTitle(id) : id.startsWith(buildPrefix)
                ? id.slice(buildPrefix.length) : id.startsWith(paperPrefix) ? undefined : pathFor(s, id)}
              themeFile={(id) => id === preview ? pdf?.path || tabTitle(id) : id.startsWith(buildPrefix)
                ? id.slice(buildPrefix.length) : pathFor(s, id) || ""}
              arrangement={prefs.arrangement}
              layout={layout}
              update={setLayout}
              storageKey={workspaceKey}
              dropType={projectFile}
              dropPath={(dt, el) => {
                const path = dt.getData(projectFile);
                const file = el.closest<HTMLElement>(".wa-editor[data-file-id]")
                  ?.dataset.fileId;
                if (
                  isFigure(path) &&
                  file &&
                  isTeX(pathFor(s, file) || "") &&
                  el.closest(".wa-surface")
                )
                  return;
                setMarker(null);
                if (s.builds.pdf?.path === path) return preview;
                return (
                  s.files[path]?.id ||
                  (s.builds.outputs.includes(path)
                    ? buildPrefix + path
                    : undefined)
                );
              }}
            >
              {editorPane}
            </WorkspacePanes>
          </div>
        </div>
        {paneMenu.popup(tabTitle)}
        {panel && near && (
          <Nearby floating
            key={panel}
            anchor={near}
            label={panelTitles()[panel]}
            close={() => A("")}
            className={"wa-near wa-near-" + panel}
          >
            <NearbyTitle className="wa-bar"><strong className="wa-grow">{panelTitles()[panel]}</strong></NearbyTitle>
            <Panel kind={panel} {...aux} closePanel={() => A("")} />
          </Nearby>
        )}
        {panel && !near && (
          <aside
            className={"wa-panel" + (dockTools ? "" : " wa-floating-panel")}
            style={dockTools ? { width: inspectorWidth } : undefined}
          >
            <div className="wa-bar">
              <strong className="wa-grow">{panelTitles()[panel]}</strong>
              <button title={tr("Close", "关闭")} onClick={() => A("")}>
                <X />
              </button>
            </div>
            <Panel key={panel} kind={panel} {...aux} />
          </aside>
        )}
      </div>
      {conflict && (
        <div className="wa-shade">
          <div className="wa-form wa-merge" role="dialog" aria-modal="true">
            <h2>{tr("Overlapping edits", "修改冲突")}</h2>
            <p>
              {tr(
                "Your local draft is preserved. Download it or compare it with the latest source.",
                "已保留本地草稿。可以下载草稿或与磁盘版本对照。",
              )}
            </p>
            {Object.values<any>(conflict.batch).map((d) => (
              <button
                key={d.name}
                onClick={() =>
                  download(
                    base(d.name),
                    btoa(unescape(encodeURIComponent(d.text))),
                  )
                }
              >
                <Download />
                {d.name}
              </button>
            ))}
            {conflict.data?.context?.sha ? (
              <>
                <strong>{conflict.data.context.name}</strong>
                <details>
                  <summary>{tr("Common original", "共同原稿")}</summary>
                  <pre>{conflict.data.context.base}</pre>
                </details>
                <div className="wa-comparison">
                  <label>
                    {tr("On disk", "磁盘版本")}
                    <textarea readOnly value={conflict.data.context.current} />
                  </label>
                  <label>
                    {tr("Your draft · edit to merge", "你的草稿 · 在这里合并")}
                    <textarea
                      value={conflict.merged}
                      onChange={(e) =>
                        C({ ...conflict, merged: e.target.value })
                      }
                    />
                  </label>
                </div>
                <button
                  className="wa-primary"
                  onClick={() => {
                    const { name, sha } = conflict.data.context;
                    const draft = drafts.current[name];
                    if (!draft || draft !== conflict.batch[name]) return;
                    drafts.current[name] = {
                      ...draft,
                      text: conflict.merged,
                      resolved_against: sha,
                    };
                    persist();
                    C(null);
                    E("");
                    update({
                      ...state.current,
                      texts: { ...state.current.texts },
                    });
                    flush().catch(() => {});
                  }}
                >
                  {tr("Save merged draft", "保存合并结果")}
                </button>
              </>
            ) : (
              <p>{conflict.data?.detail}</p>
            )}
            <div className="wa-row">
              <button onClick={() => C(null)}>
                {tr("Keep editing", "继续编辑")}
              </button>
              <ConfirmAction
                question={tr(
                  "Discard local drafts and read from disk?",
                  "放弃本地草稿并重新读取磁盘版本？",
                )}
                action={async () => {
                  drafts.current = {};
                  persist();
                  C(null);
                  E("");
                  update(await api(path));
                }}
              >
                {tr("Reload from disk", "从磁盘重新载入")}
              </ConfirmAction>
            </div>
          </div>
        </div>
      )}
      {(error || status) && (
        <div className="wa-notice" role={error ? "alert" : "status"}>
          <span>{error || status}</span>
          <button
            onClick={() => {
              E("");
              Status("");
            }}
          >
            <X />
          </button>
        </div>
      )}
      <div className="wa-footer wa-bar">
        <button onClick={() => flush().catch(() => {})}>
          {dirty ? <Clock3 /> : <Check />}
          {dirty ? tr("Saving…", "保存中…") : tr("Saved locally", "本地已保存")}
        </button>
        {shared.room && (
          <button onClick={() => toggle("share")} title={shared.error}>
            {shared.error || shared.pending || dirty
              ? tr("Sync pending", "待同步")
              : tr("Synced", "已同步")}
          </button>
        )}
        <span className="wa-desktop">
          {words.toLocaleString()} {tr("words · estimate", "字词 · 估算")}
        </span>
        <button onClick={() => toggle("review")}>
          {s.track ? tr("Tracking", "记录修订中") : tr("Review", "审阅")}
        </button>
        <div className="wa-grow" />
        {sync.hint && <span role="status">{sync.hint}</span>}
        {latest && (
          <button
            onClick={() => toggle("log")}
            title={tr("Logs", "日志")}
            className={latest.status === "failed" ? "wa-warn" : ""}
          >
            <ListTree />#{latest.seq}{" "}
            {running
              ? tr("Building…", "编译中…")
              : latest.status === "failed"
                ? latest.error?.includes("enter_context")
                  ? tr("Reload Atlas service", "请重载 Atlas 服务")
                  : tr("Failed", "失败")
                : latest.status === "succeeded"
                  ? tr("Built", "成功")
                  : latest.status}
          </button>
        )}
        {pdf && (
          <span className={stale ? "wa-warn" : ""}>
            PDF #{pdf.seq}{" "}
            {stale &&
              !sync.hint &&
              tr("· Last build, approximate sync", "· 按上次编译近似定位")}
          </span>
        )}
        <button
          title={panelTitles().prefs}
          onClick={(e) => toggle("prefs", e.currentTarget)}
        >
          <Settings2 />
        </button>
      </div>
    </div>
  );
}

function Tree({
  expansionKey,
  selectOutline,
  outlinePanel,
  projectControls,
  mid,
  renameRoot,
  s,
  showPdf,
  refresh,
  activeFile,
  open,
  url,
  selected,
  U,
  folder,
  run,
  chooseFiles,
  files,
  newItem,
  treeAction,
  editTree,
  catalog,
  catalogNode,
  viewFolder,
  toggle,
  visible,
  floating,
}) {
  const [outlineMode, B] = useState(false);
  // Initially open only the root. Build outputs may appear after mounting.
  const [expandedPaths, setExpandedPaths] = useTreePaths(expansionKey, [""]);
  const { outputs, bundles, treeFiles, dirs } = React.useMemo(() => {
    const outputs: string[] = s.builds.outputs || [];
    const bundles = new Map<string, string[]>();
    const realFiles = Object.keys(s.files);
    return {
      outputs,
      bundles,
      treeFiles: [...new Set([...realFiles, ...outputs])],
      dirs: s.tree?.folders || s.folders,
    };
  }, [s.builds.outputs, s.tree?.folders, s.files, s.folders]);
  const collapsed = ["", ...dirs].filter((path) => !expandedPaths.has(path));
  function fold(paths: string[]) {
    const closed = new Set(paths);
    setExpandedPaths(new Set(["", ...dirs].filter((path) => !closed.has(path))));
  }
  useEffect(() => {
    if (!treeAction) return;
    const where = treeAction.where;
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      next.add("");
      for (let path = where; path; path = parent(path)) next.add(path);
      return next;
    });
  }, [treeAction]);
  const reveal = (n: string) =>
    run({
      op: "reveal",
      name: n,
      directory: dirs.includes(n),
      output: outputs.includes(n),
    });
  // Materialize the virtual group in the same transaction as its first write.
  function destination(where: string) {
    const files = bundles.get(where);
    if (!files) return {};
    return {
      into_bundle: {
        path: where,
        items: files.map((path) => ({ path, stamp: s.tree.stamps[path] })),
      },
    };
  }
  const fileTree = (
    <div className="wa-file-tree">
      <ProjectFileTree
        kind="wa"
        root={s.folder}
        title={s.title}
        renameRoot={renameRoot}
        dirs={dirs}
        files={treeFiles}
        bundles={bundles}
        stamps={s.tree?.stamps || {}}
        selected={selected}
        select={(paths) => {
          U(paths);
          selectOutline(paths.length === 1 && isTeX(paths[0]) ? paths[0] : "");
        }}
        collapsed={collapsed}
        fold={fold}
        current={activeFile}
        create={newItem}
        edit={treeAction}
        endEdit={() => editTree(null)}
        save={async (dir, name) => {
          await run(
            {
              ...destination(parent(name)),
              ...(dir
                ? { op: "mkdir", name }
                : { op: "save", edits: [{ name, text: "" }] }),
            },
            () => {
              U([name]);
              if (!dir) open(name);
            },
            true,
          );
        }}
        rewrite
        execute={async (p) => {
          await run(
            { op: "tree", ...p, ...destination(p.target) },
            (next) => {
              U(next.result.paths || []);
            },
            true,
          );
        }}
        open={(n, side) => {
          if (s.builds.pdf?.path === n) showPdf(side);
          else open(n, undefined, undefined, side);
        }}
        share={(paths) => shareFile(paths.map(path => ({
          kind: "writing", id: mid, path, output: outputs.includes(path),
        })))}
        reveal={reveal}
        openRoot={() => run({ op: "reveal", open_folder: true })}
        refresh={refresh}
        upload={(list, dir) => files(list, dir, destination(dir))}
        drag={(dt, n) => {
          if (!bundles.has(n)) {
            dt.setData(projectFile, n);
            if (isFigure(n)) dt.setData(projectFile + "-figure", "1");
          }
        }}
        trash={s.tree?.trash || []}
        download={(n) => {
          const a = document.createElement("a");
          a.href = url(n);
          a.download = base(n);
          a.click();
        }}
        footer={
          <>
            <div className="wa-tree-head wa-tree-tools">
              <button
                className="wa-grow"
                onClick={() => B(!outlineMode)}
                aria-expanded={outlineMode}
              >
                {outlineMode ? <ChevronDown /> : <ChevronRight />}
                <ListTree />
                {tr("Outline", "大纲")}
              </button>
              <button
                title={tr("Search project", "搜索项目")}
                onClick={(e) => toggle("search", e.currentTarget)}
              >
                <Search />
              </button>
            </div>
            {outlineMode && outlinePanel}
          </>
        }
      />
    </div>
  );
  return (
    <aside
      id="wa-files"
      aria-label={tr("Files and outline", "文件与大纲")}
      hidden={!visible}
      className={"wa-tree" + (floating ? " wa-floating-tree" : "")}
    >
      <div className="rs-local-project">{projectControls}</div>
      <ProjectSections
        storageKey={"wa-tree:" + catalog.owner}
        hasPapers={!!catalog.attached?.views.length}
        files={fileTree}
      >
        <ProjectFolders
          catalog={catalog}
          current={catalogNode}
          open={viewFolder}
          side={(n) => viewFolder(n, true)}
        />
      </ProjectSections>
    </aside>
  );
}
