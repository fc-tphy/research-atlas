import { usePositionWriter } from "./readerPosition";
import { onDemand } from "./onDemand";
import { shareActions } from "./FileShare";
import { useNameEditor, type RenameTitle } from "./NameEditor";
import { atButton } from "./Nearby";
import { ThemeSidebar } from "./appearance";
import { treeLevel } from "./treeLevel";
import { LibraryFolderDialog, linksLabel } from "./LibraryFolders";
import { t as tr, workCount, versionLabel } from "./locale";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FileText,
  FolderOpen,
  FolderPlus,
  FolderTree,
  PanelLeftClose,
  Layers2,
  Link2,
  LibraryBig,
  Search,
  Settings2,
  X,
} from "lucide-react";
import {
  api,
  asBase64,
  Button,
  Empty,
  ErrorLine,
  Field,
  L,
  Modal,
  Row,
  useLoad,
} from "./shared";
import { createPortal } from "react-dom";
import {
  AssistantToggle,
  DetailsToggle,
  PanelSwitch,
  useDesk,
  useResourceList,
  ResourceCollection,
  stored,
  remember,
} from "./workspaceUI";
import { CatalogTable, useColumns } from "./CatalogTable";
import { CatalogViewOptions } from "./CatalogViewOptions";
import { AiPermissions } from "./AiPermissions";
import { CitationPopover } from "./CitationPopover";
import { folderName, viewName } from "./catalogNames";
import { useFolderDrag, type FolderMove } from "./folderDrag";
import { FolderNameHint } from "./FolderNameHint";
import { useReadingDock } from "./useReadingDock";
import { ReadingTabs } from "./ReadingTabs";
import { useTabGroups } from "./TabGroups";
import { Assistant } from "./Assistant";
import {
  hasWorkDrag,
  readWorkDrag,
  writeWorkDrag,
  type WorkTransfer,
  type TransferMode,
} from "./workTransfer";
import "./literature.css";
import { PaneHandoff, PdfEntry } from "./PaneHandoff";
import { ResizablePanes } from "./ResizablePanes";
import { usePdfComparison } from "./useTabRead";
const ArticleReader = onDemand(() =>
  import("./ArticleReader").then((x) => ({ default: x.ArticleReader })),
  () => <p data-opening="true">{tr("打开原件…")}</p>,
);
const PAGE_SIZE = 60;
// Keep sub-page scroll and zoom updates local. The desk still publishes
// page changes, while chat reads the exact current location on demand.
function PositionedArticle({ position, changePosition, ...props }: {
  position: () => Row;
  changePosition: (patch: Row, redraw: (() => void) | null) => void;
} & React.ComponentProps<typeof ArticleReader>) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  return <ArticleReader {...props} getPos={position}
    setPos={(patch: Row, quiet = false) => changePosition(patch, quiet ? null : redraw)} />;
}

// A page scroll should not replace all the tab listeners. Dispatch gestures
// to the latest committed layout, even when the visible tab has not changed.
type TabGestures = {
  prepare(tab: Row): void;
  grab(e: React.PointerEvent<HTMLDivElement>, id: string, title: string): void;
  close(id: string): void;
  choose(e: React.MouseEvent, tab: Row): void;
  tabMenu(tab: Row, origin: HTMLElement, point?: React.MouseEvent): void;
  groupDrag(e: React.DragEvent, group: string, target?: Row): void;
};
const ReadingTab = React.memo(function ReadingTab({
  tab: t, active, picked, groupColor, over, close, gestures,
}: {
  tab: Row; active: boolean; picked: boolean; groupColor?: string;
  over: boolean; close: string; gestures: React.RefObject<TabGestures>;
}) {
  return (
    <div
      data-tab={t.id}
      data-name-row
      data-picked={picked || undefined}
      data-asset={t.asset}
      data-group={t.group_id || undefined}
      data-group-color={groupColor}
      data-drop-group={over || undefined}
      className={"read-tab " + (active ? "current" : "")}
      onPointerDown={(e) => {
        if (!e.button && !e.metaKey && !e.ctrlKey && !e.shiftKey &&
            (e.target as Element).closest("button:first-child")) gestures.current.prepare(t);
        gestures.current.grab(e, t.id, t.title);
      }}
      onClick={(e) => {
        const button = (e.target as Element).closest("button");
        if (!button) return;
        if (button.classList.contains("tab-dismiss")) return gestures.current.close(t.id);
        gestures.current.choose(e, t);
      }}
      onKeyDown={(e) => {
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          gestures.current.tabMenu(t, e.currentTarget.querySelector("button")!);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        gestures.current.tabMenu(t, e.currentTarget.querySelector("button")!, e);
      }}
      onDragOver={(e) => gestures.current.groupDrag(e, t.group_id || "", t)}
      onDrop={(e) => gestures.current.groupDrag(e, t.group_id || "", t)}
    >
      <TabLabel title={t.title} pinned={!!t.pinned} close={close} />
    </div>
  );
});
const TabLabel = React.memo(function TabLabel({
  title, pinned, close,
}: { title: string; pinned: boolean; close: string }) {
  return <>
    <button aria-label={title}>
      {pinned ? <Bookmark size={12} /> : <FileText size={12} />}
      <span data-folder-label translate="no">{title}</span>
    </button>
    <button type="button" className="tab-dismiss" title={close}
      aria-label={close + " · " + title}>
      <X size={11} />
    </button>
  </>;
});
const endpoint = (path: string, method = "GET", p?: any) =>
  api("literature/" + path, method, p);
const statuses: Row = {
  queued: "排队",
  analyzing: "分析中",
  completed: "已解读",
  waiting_parse: "等待提取",
  waiting_original: "等待下载原文",
  awaiting_fulltext: "仅摘要 · 待补全文",
  needs_content: "待补资料",
  local_only: "已本地整理",
  waiting_model: "模型待恢复",
  paused: "已暂停",
  withdrawn: "已撤销",
  not_started: "待整理",
  indexed: "已索引",
  verified: "原件可读",
  failed: "处理失败",
};
function Tool({ icon: Icon, label, action, active }: any) {
  return (
    <button
      type="button"
      className={"desk-icon" + (active ? " active" : "")}
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={action}
    >
      <Icon size={17} />
    </button>
  );
}
function Divider({ side, width, save }: any) {
  const min = side === "right" ? 240 : 150;
  function change(e: any) {
    const x = e.clientX,
      w =
        e.currentTarget[
          side === "right" ? "nextElementSibling" : "previousElementSibling"
        ]?.getBoundingClientRect().width || width,
      handle = e.currentTarget;
    if (e.nativeEvent.isTrusted) handle.setPointerCapture(e.pointerId);
    let next = w;
    const move = (v: any) => {
      next = Math.max(
        min,
        Math.min(650, w + (v.clientX - x) * (side === "left" ? 1 : -1)),
      );
      document
        .querySelector<HTMLElement>(".literature-desk")
        ?.style.setProperty("--" + side + "-width", next + "px");
    };
    const end = (v: PointerEvent) => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("lostpointercapture", end);
      if (v.type === "pointerup") save(next);
      else
        handle
          .closest(".literature-desk")
          ?.style.setProperty("--" + side + "-width", width + "px");
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("lostpointercapture", end);
  }
  return (
    <div
      className="desk-divider"
      data-side={side}
      role="separator"
      tabIndex={0}
      aria-label={tr("调整面板宽度")}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={650}
      aria-valuenow={width}
      onPointerDown={change}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          save(
            Math.max(
              min,
              Math.min(
                650,
                width +
                  (e.key === "ArrowRight" ? 20 : -20) *
                    (side === "left" ? 1 : -1),
              ),
            ),
          );
        }
      }}
    />
  );
}
export function LiteratureDesk({
  libraryName,
  incoming,
  focus: incomingFocus,
  open,
  act,
  refresh,
  rev,
  permissions,
  searchActions,
  bridge,
  openingReader,
  read: arrivalRead = api,
}: any) {
  const ui = useDesk();
  const { titlePopup, editTitle, renameActions } = useNameEditor();
  const libraryLabel = libraryName || tr("我的馆藏");
  const renameLibrary: RenameTitle = anchor => editTitle({
    anchor, value: libraryLabel, label: tr("重命名馆藏"),
    save: async (title) => {
      await api("settings", "PATCH", { library_name: title });
      refresh();
    },
  });
  const prefKey = (v: string) => ui.key + ":directory:" + v;
  const getView = (v: string, layout: Row = {}) => ({
    ...layout.perView?.[v],
    ...stored<Row>(prefKey(v), {}),
  });
  function saveView(v: string, patch: Row) {
    remember(prefKey(v), { ...getView(v, layoutRef.current), ...patch });
  }
  const [counter, C] = useState(0),
    [st, SS] = useState<any>(() => openingReader?.current ?? null),
    [readerLoadError, setReaderLoadError] = useState(""),
    [view, V] = useState<string>(() => st?.layout.view ?? "framework"),
    [browseView, BrowseView] = useState<string>(() => stored(ui.key + ":folder-scheme", view)),
    [schemeToDelete, setSchemeToDelete] = useState<Row | null>(null),
    [folderLinks,setFolderLinks]=useState<Row|null>(null),
    [deletingFolder, setDeletingFolder] = useState<{folder: Row; subtree: string[]} | null>(null),
    [node, N] = useState(""),
    [q, Q] = useState(""),
    [input, Input] = useState(""),
    [recursive, Recursive] = useState(true),
    [attachmentVersion, AttachmentVersion] = useState(""),
    [filter, F] = useState<any>({}),
    [sort, Sort] = useState("updated"),
    [offset, Off] = useState(0),
    [mod, M] = useState(""),
    [subject, Sub] = useState(""),
    [res, Res] = useState<any>(),
    [field, FieldValue] = useState(""),
    [dest, Dest] = useState(""),
    [op, Op] = useState("create"),
    [receipt, Receipt] = useState<any>(),
    [pending, Pending] = useState<Record<string, any>>({}),
    [focuses, Focus] = useState<any>({}),
    [, positionChanged] = React.useReducer((n: number) => n + 1, 0),
    [expanded, Expand] = useState<Record<string, boolean>>({}),
    [cmdNode, CmdNode] = useState(""),
    [narrow, Narrow] = useState(window.innerWidth < 1050);
  const [phone, setPhone] = useState(window.innerWidth <= 700);
  const [revealWork, setRevealWork] = useState("");
  const [filing, setFiling] = useState<{items:WorkTransfer; mode:TransferMode; scheme:string} | null>(null);
  const [targetTree, targetError] = useLoad(
    () => filing ? endpoint("views?view=" + encodeURIComponent(filing.scheme)) : Promise.resolve(null),
    [filing?.scheme],
  );
  const catalogPanel = useRef<HTMLElement>(null);
  const [draggedTab, setDraggedTab] = useState("");
  const [groupDrop, setGroupDrop] = useState("");
  const acquiredAction = useRef<((asset: string) => Promise<void>) | null>(
    null,
  );
  const [pendingPanels, setPendingPanels] = useState<{
    dir?: boolean;
    assistant?: boolean;
  }>({});
  const panelWrite = useRef(0);
  const [dragged, setDragged] = useState<WorkTransfer | null>(null);
  const [clipboard, setClipboard] = useState<{
    items: WorkTransfer;
    mode: TransferMode;
  } | null>(null);
  const [inspectSelection, inspect] = useState(false);
  const [dropTarget, setDropTarget] = useState("");
  const [fileHover, setFileHover] = useState("");
  const [importing, setImporting] = useState(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const [dragExpanded, setDragExpanded] = useState<string[]>([]);
  const positions = usePositionWriter();
  const search = useRef<HTMLInputElement>(null),
    scrollBox = useRef<HTMLDivElement>(null),
    composing = useRef(false),
    debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    saved = useRef(new Map<string, Row>()),
    timers = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; update: Row }>()),
    commands = useRef(Promise.resolve()),
    mutations = useRef(0),
    lastClick = useRef<Row | null>(null),
    applied = useRef(false),
    incomingRef = useRef(""),
    layoutRef = useRef<any>({}),
    stateRef = useRef<any>(null);
  const [tick, Tick] = useState(0);
  const columns = useColumns(view, st?.layout?.columns);
  const [treeResult, te, setTreeResult] = useLoad(
      async () => ({
        view,
        data: await arrivalRead(
          "literature/views?fallback=true&view=" + encodeURIComponent(view),
        ),
      }),
      [view, rev, counter],
      null,
    ),
    catalogTree =
      treeResult?.view === view && treeResult.data.view === view
        ? treeResult.data
        : null,
    l = st?.layout || {},
    tabs: Row[] = st?.tabs || [],
    groups: Row[] = st?.groups || [],
    selectedNode = catalogTree?.nodes?.find((n) => n.id === node),
    intent = selectedNode?.data.intent || selectedNode?.data.context || "",
    criteria: any = {
      view,
      table: true,
      descending: columns.pref.descending,
      recursive,
      node: node || null,
      q,
      filter,
      sort,
      search_in: "all",
      intent,
      offset,
      limit: PAGE_SIZE,
    },
    queryKey = JSON.stringify(criteria);
  const [otherTree, browseError] = useLoad(
    () =>
      browseView === view
        ? Promise.resolve(null)
        : endpoint(
            "views?fallback=true&view=" + encodeURIComponent(browseView),
          ).then((data) => ({ requested: browseView, data })),
    [browseView, view, rev, counter],
  );
  const tree =
    browseView === view
      ? catalogTree
      : otherTree?.requested === browseView &&
          otherTree.data.view === browseView
        ? otherTree.data
        : null;
  const catalogScope = "catalog:" + view + ":" + node;
  const folderDrag = useFolderDrag(tree?.nodes || [], moveFolder);
  const hoverFolder = folderDrag.landing?.placement === "inside" ? folderDrag.landing.id : dragged ? dropTarget : "";
  useEffect(() => {
    if (!dragged && !folderDrag.source) setDragExpanded(ids => ids.length ? [] : ids);
    if (!hoverFolder) return;
    const timer = setTimeout(() => setDragExpanded(ids => ids.includes(hoverFolder) ? ids : [...ids, hoverFolder]), 550);
    return () => clearTimeout(timer);
  }, [hoverFolder, dragged, folderDrag.source]);
  // Restoring a reader needs its directory tree, not an offscreen page of
  // search results. Begin the table on intent and retain it for the return.
  const panes: string[] = l.panes || [];
  const reader = l.screen === "reader" && panes.length > 0;
  const [catalogRequested, requestCatalog] = useState(false);
  const needCatalog = !!st && (!reader || catalogRequested);
  useEffect(() => {
    if (st && !reader) requestCatalog(true);
  }, [!!st, reader]);
  const [queryResult, err] = useLoad(
    async () => ({
      key: queryKey,
      scope: catalogScope,
      data:
        needCatalog && catalogTree && (!node || selectedNode)
          ? await endpoint("query", "POST", criteria)
          : null,
    }),
    [queryKey, needCatalog, !!catalogTree, !!selectedNode, rev, counter, tick],
    null,
  );
  const list = queryResult?.key === queryKey ? queryResult.data : null;
  useEffect(() => {
    if (list && list.offset && !list.items.length)
      Off(Math.floor(Math.max(0, list.matched - 1) / PAGE_SIZE) * PAGE_SIZE);
  }, [list]);
  const shown = queryResult?.scope === catalogScope ? queryResult.data : null;
  const rowOpen = (w: Row) =>
    act(async () => {
      const hit = !w.match?.length ? w.hits?.[0] : null;
      if (hit?.type === "annotation")
        await source({ id: hit.id, kind: "anchor" });
      else if (hit?.type === "fulltext") await read(w.id, hit.asset_id, hit);
      else await read(w.id);
    });
  const resource = useResourceList({
    scope: catalogScope,
    rows: list?.items || [],
    allKey: queryKey,
    order: list?.result_ids,
    open: rowOpen,

    toTarget: (w) => ({ ...w, kind: "work", scope: intent }),
    onWorkDrag: (data, works) => {
      const payload = transferItems(works);
      writeWorkDrag(data, payload);
      setDragged(payload);
    },
    onSelect: (rows) =>
      remember(
        ui.key + ":" + catalogScope + ":labels",
        Object.fromEntries(rows.slice(0, 8).map((r) => [r.id, r.title])),
      ),
    actions: (w, selected) => [
      {
        label: tr("在新窗口打开"),
        navigation: true,
        run: () =>
          safe({
            op: "open",
            work: w.id,
            node: node || undefined,
            intent,
            new_pane: true,
          }),
      },
      ...(selected.length > 1 || w.assets?.some(a => a.readable)
        ? shareActions(selected.map(({id}) => ({ kind: "work", id, node: node || undefined })))
        : []),
      {
        label: tr("在文件夹中显示"),
        run: () => act(() => resolveOriginal(w.id, revealLocally)),
      },
      ...(w.assets?.some(a => a.readable && /\.pdf$/i.test(a.filename)) ? [{
        label: tr("将 PDF 另存为…"),
        run: () => act(() => resolveOriginal(w.id, savePdf, true)),
      }] : []),
      { label: tr("在总馆藏中打开"), run: () => revealInLibrary(w.id) },
      {
        label: tr("评分详情"),
        run: () => {
          ui.target([{ ...w, kind: "work", scope: intent }]);
          ui.tab("scores");
        },
      },
      {
        label: tr("发送到 AI 对话"),
        run: () => {
          setPending({
            libraryWorks: selected.map((r) => r.id),
            sourceNode: node,
          });
          showAI(true);
        },
      },
      ...(["copy", "move"] as const).map(mode => ({
        label: tr(mode === "copy" ? "复制到…" : "移动到…"),
        run: () => {
          Dest("");
          setFiling({items:transferItems(selected.map(r => r.id)), mode, scheme:browseView});
          M("filing");
        },
      })),
      { label: "BibTeX", preview: (anchor, close) =>
        <CitationPopover ids={selected.map(r => r.id)} anchor={anchor} close={close}/> },
      {
        label: tr("分析选中文献"),
        run: () => act(async () => {
          const result = await endpoint("analyze-selection","POST",{works:selected.map(r=>r.id)});
          Receipt({notice: "已安排分析 {n} 篇文献", n:result.scheduled});
        }),
      },
      {
        label: tr("AI 整理"),
        run: () => {
          showAI(true);
          setPending({ batch: selected.map((r) => r.id) });
        },
      },
      ...(node
        ? [
            ["remove", "从此目录移除"],
          ].map(([op, label]) => ({
            label: tr(label),
            run: () => chooseCmd(op),
          }))
        : []),
    ],
  });
  const sel = resource.state.ids;
  const inspected = dragged?.works || (inspectSelection ? sel : []);
  const membershipKey = JSON.stringify([ui.library, browseView, inspected]);
  const foldedHints = useRef(new Set<string>());
  useEffect(() => foldedHints.current.clear(), [membershipKey]);
  const [membership, membershipError] = useLoad(
    async () =>
      inspected.length && ui.library
        ? {
            key: membershipKey,
            counts: (
              await endpoint("folder-memberships", "POST", {
                library_id: ui.library,
                view: browseView,
                works: inspected,
              })
            ).counts,
          }
        : null,
    [membershipKey, counter, rev],
  );
  const commonFolders = new Set(
    Object.entries(membership?.key === membershipKey ? membership.counts : {})
      .filter(([, count]) => count === inspected.length)
      .map(([id]) => id),
  );
  const revealedParents = new Set<string>();
  if (inspectSelection)
    for (const id of commonFolders)
      for (const parent of pathTo(id).slice(0, -1))
        revealedParents.add(parent.id);
  const Sel = (ids: string[]) =>
    resource.commit(ids, ids.at(-1) || "", ids[0] || "");
  const density =
    l.density === "compact"
      ? "compact"
      : l.density === "spacious"
        ? "spacious"
        : "standard";
  function activeTab(session: Row) {
    const layout = session.layout;
    return (
      layout.screen === "reader" &&
      session.tabs.find((t) => t.id === layout[layout.active || "left"])
    );
  }
  function catalogTargets(v: string, n: string) {
    const scopeKey = "catalog:" + v + ":" + n,
      ids = ui.getPick(scopeKey).ids;
    const titles = stored<Record<string, string>>(
      ui.key + ":" + scopeKey + ":labels",
      {},
    );
    return resource.items(ids).map((r) => ({
      ...r,
      title: r.title || titles[r.id],
      kind: "work",
      scope: getView(v).intents?.[n] || "",
    }));
  }
  function syncTarget(session: Row, initial = false) {
    const tab = activeTab(session);
    if (tab) {
      const target = {
        id: tab.work,
        kind: "work",
        title: tab.title,
        asset: tab.asset,
        version: tab.version,
        scope: tab.intent || "",
        position: pos(tab, session.layout.activePane),
      };
      if (initial) ui.restoreDocument(target);
      else ui.documentTarget(target);
    } else {
      const v = session.layout.view ?? "framework",
        n = session.layout.node || "";
      ui.documents.current.delete(ui.key + ":" + ui.page);
      ui.target(catalogTargets(v, n));
    }
  }
  useEffect(() => {
    if (!bridge) return;
    bridge.current = {
      source,
      readingPdf: () => {
        const tab = st?.layout.screen === "reader" && activeTab(st);
        return tab?.asset && /\.pdf$/i.test(tab.filename)
          ? { asset: tab.asset, size: tab.size, page: pos(tab, l.activePane)?.page ?? 0 }
          : null;
      },
      captureOrigin: () => {
        const tab = st && activeTab(st);
        if (tab) {
          const p = pos(tab, st.layout.activePane);
          return { kind:"work", work:tab.work, asset:tab.asset, version:tab.version,
            section:p.page ?? 0, location:(tab.filename?.toLowerCase().endsWith(".pdf") ? "p. " : "§ ") + ((p.page ?? 0) + 1) };
        }
        if (sel.length === 1) return { kind:"work", work:sel[0] };
      },
      focusMode: (focus: boolean) => safe({ op: "layout", layout: { focus } }),
      showDirectory: () => showDirectory(true),
      acquire: (w: Row) => {
        acquiredAction.current = null;
        Sub(w.id);
        AttachmentVersion(w.selected_version || "");
        M("acquire");
      },
    };
    return () => {
      bridge.current = null;
    };
  });
  useEffect(() => {
    if (
      reader || !list?.items.some((w) =>
        ["queued", "waiting_parse", "analyzing"].includes(w.analysis),
      )
    )
      return;
    const t = setTimeout(() => Tick((n) => n + 1), 1800);
    return () => clearTimeout(t);
  }, [list, reader]);
  const activePane = l.activePane;
  const comparing = React.useMemo(() =>
    tabs.length > 1 && tabs.filter(tab => /\.pdf$/i.test(tab.filename)).length > 1, [tabs]);
  usePdfComparison(comparing, reader);
  const strip = useTabGroups({ groups, tabs, rail: l.rail, active: reader ? l[activePane] : undefined,
    submit: command, act, drop: groupDrag, hovering: groupDrop });
  const readingDock = useReadingDock(ui.key, tabs, l, setDraggedTab, command, act, strip,
    (id, side) => pos(tabs.find(tab => tab.id === id), side));
  const left = tabs.find((t) => t.id === l.left);
  const right = tabs.find((t) => t.id === l.right);
  useEffect(() => {
    inspect(false);
    if (reader || mod) return;
    const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control";
    const matches = (e: KeyboardEvent) => e.key === "Meta" || e.key === modifier;
    const down = (e: KeyboardEvent) => {
      if (!matches(e) || e.repeat || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest(
        'input,textarea,[contenteditable=true],[role=dialog],.desk-ai',
      )) return;
      inspect(true);
    };
    const release = () => inspect(false);
    const up = (e: KeyboardEvent) => { if (matches(e)) release(); };
    const visibility = () => { if (document.hidden) release(); };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [reader, mod]);
  const active = reader ? tabs.find((t) => t.id === l[activePane]) : null;
  useEffect(() => {
    if (
      !revealWork ||
      reader ||
      node ||
      q ||
      Object.keys(filter).length ||
      !list
    )
      return;
    const index = list.result_ids.indexOf(revealWork);
    if (index < 0) {
      setRevealWork("");
      return;
    }
    const page = Math.floor(index / PAGE_SIZE) * PAGE_SIZE;
    if (offset !== page) {
      Off(page);
      return;
    }
    const row = catalogPanel.current?.querySelector<HTMLElement>(
      '.catalog-row[data-work="' + CSS.escape(revealWork) + '"]',
    );
    if (!row) return;
    resource.commit([revealWork], revealWork, revealWork);
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest", inline: "nearest" });
    setRevealWork("");
  }, [revealWork, reader, list, node, q, filter, offset]);
  const layout = (changes: any) => command({ op: "layout", layout: changes });
  useLayoutEffect(() => {
    let alive = true;
    function restore(s: Row) {
      if (!alive) return;
      SS(s);
      stateRef.current = s;
      layoutRef.current = s.layout;
      const v = s.layout.view ?? "framework";
      const pref = getView(v, s.layout);
      const n = s.layout.node ?? pref.node ?? "";
      loadView(v, n, pref);
      const browsed = stored(ui.key + ":folder-scheme", v);
      BrowseView(browsed);
      Expand(getView(browsed, s.layout).expanded || {});
      syncTarget(s, true);
      applied.current = true;
    }
    if (openingReader?.current) {
      restore(openingReader.current);
      openingReader.current = null;
    } else {
      endpoint("reader").then(restore).catch(error => { if (alive) setReaderLoadError(error.message); });
    }
    return () => {
      alive = false;
      applied.current = false;
    };
  }, []);
  useEffect(() => {
    const cb = () => {
      Narrow(window.innerWidth < 1050);
      setPhone(window.innerWidth <= 700);
    };
    window.addEventListener("resize", cb);
    return () => window.removeEventListener("resize", cb);
  }, []);
  // Paint an already open tab on click. Keep structural changes (split, close,
  // grouping, etc.) in order. Only consecutive clicks in one pane can replace
  // a queued focus write. The service remains authoritative on error.
  function clickTab(t: Row) {
    const p = { op: "focus", tab: t.id };
    if (mutations.current || !activePane || !reader) return safe(p);
    if ((lastClick.current?.tab ?? active?.id) === t.id) return;
    lastClick.current = p;
    const layout = { ...l, [activePane]: t.id };
    if (panes[0] === activePane) layout.left = t.id;
    if (panes[1] === activePane) layout.right = t.id;
    if (layout.left === layout.right) layout.compare = false;
    const preview = { ...st, layout };
    SS(preview);
    syncTarget(preview);
    act(() => command(p, true));
  }
  function command(p: any, immediate = false) {
    if (!immediate) mutations.current++;
    const promise = commands.current.then(async () => {
      const prior = stateRef.current;
      if (immediate && lastClick.current !== p) return prior;
      // Pointer and keyboard focus often arrive together. Compare after earlier
      // navigation has completed so a fast second click always wins.
      if (
        p.op === "activate_pane" &&
        (prior?.layout.activePane === p.pane ||
          !prior?.layout.panes.includes(p.pane))
      )
        return prior;
      let s: Row;
      try {
        s = await endpoint("reader", "POST", p);
      } catch (error) {
        if (immediate && lastClick.current === p && applied.current) {
          SS(prior);
          syncTarget(prior);
        }
        throw error;
      }
      readingDock.groupLayout(p, s.layout);
      stateRef.current = s;
      layoutRef.current = s.layout;
      if (!applied.current || (immediate && lastClick.current !== p)) return s;
      SS(s);
      const navigation =
        [
          "open",
          "focus",
          "split",
          "activate_pane",
          "close_pane",
          "group_close",
          "group_restore",
          "group_forget",
          "close",
        ].includes(p.op) ||
        (p.op === "layout" &&
          ["screen", "active", "right"].some((k) => k in p.layout));
      if (
        !s.resolution && (!immediate || activeTab(s)?.id !== p.tab) &&
        navigation &&
        (!prior ||
          activeTab(prior)?.id !== activeTab(s)?.id ||
          prior.layout.screen !== s.layout.screen ||
          prior.layout.activePane !== s.layout.activePane ||
          p.op === "focus" ||
          p.op === "open" ||
          "screen" in (p.layout || {}))
      )
        syncTarget(s);
      if (s.resolution) {
        showFiles(
          p.work,
          s.resolution,
          p.new_pane
            ? (asset) => command({ ...p, asset }).then(() => {})
            : undefined,
        );
      }
      return s;
    }).finally(() => {
      if (!immediate) mutations.current--;
      if (lastClick.current === p) lastClick.current = null;
    });
    commands.current = promise.catch(() => {});
    return promise;
  }
  function safe(p: any) {
    act(() => command(p));
  }
  function pos(t: Row, pane: string) {
    const key = t.id + ":" + pane;
    const persisted = t.pane_positions?.[pane];
    return (
      saved.current.get(key) ||
      positions.read("atlas-position:" + key, null) ||
      persisted ||
      stored("atlas-position:" + t.id, null) ||
      t.position ||
      {}
    );
  }
  function setPosition(t: Row, pane: string, patch: Row, redraw: (() => void) | null = positionChanged) {
    const key = t.id + ":" + pane;
    const current = pos(t, pane);
    if (Object.keys(patch).every((field) => Object.is(current[field], patch[field]))) return;
    const position = { ...current, ...patch };
    const update = { op: "position", tab: t.id, pane, position };
    saved.current.set(key, position);
    if (current.page !== position.page || current.section !== position.section)
      positionChanged();
    else redraw?.();
    positions.save("atlas-position:" + key, position);
    clearTimeout(timers.current.get(key)?.timer);
    const timer = setTimeout(() => {
      timers.current.delete(key);
      endpoint("reader", "POST", update).catch(() => {});
    }, 220);
    timers.current.set(key, { timer, update });
  }
  // Keep positions for open tabs only. Pending writes own their payload so
  // closing a pane during the debounce cannot lose its last position.
  useEffect(() => {
    if (!saved.current.size) return;
    const open = new Set(tabs.map(t => t.id));
    for (const key of saved.current.keys()) {
      const split = key.lastIndexOf(":");
      if (!open.has(key.slice(0, split)) || !panes.includes(key.slice(split + 1)))
        saved.current.delete(key);
    }
  }, [tabs, panes]);
  useEffect(() => () => {
    for (const {timer, update} of timers.current.values()) {
      clearTimeout(timer);
      endpoint("reader", "POST", update).catch(() => {});
    }
    timers.current.clear();
  }, []);
  async function read(work: string, asset?: string, loc?: any, pane?: string) {
    const s = await command({
      op: "open",
      work,
      asset,
      node: node || undefined,
      intent,
      pane,
    });
    if (!s.resolution) {
      const side = s.layout.activePane;
      const t = s.tabs.find((t) => t.id === s.layout[side]);
      if (loc && t) {
        const fix = {
          ...loc,
          pdf_page_index: loc.pdf_page_index ?? loc.page ?? loc.section ?? 0,
        };
        Focus((x) => ({ ...x, [t.id + ":" + side]: fix }));
        setPosition(t, side, {
          page: fix.pdf_page_index,
          section: fix.section ?? fix.pdf_page_index,
          scroll: 0,
        });
      }
      M("");
    }
  }
  useEffect(() => {
    if (!incoming) {
      incomingRef.current = "";
      return;
    }
    if (!st) return;
    const key = incoming.id + ":" + JSON.stringify(incomingFocus || {});
    if (key !== incomingRef.current) {
      incomingRef.current = key;
      if (incomingFocus?.acquire) {
        Sub(incoming.id);
        AttachmentVersion(incomingFocus.version || "");
        M("acquire");
        return;
      }
      act(() => read(incoming.id, incomingFocus?.asset_id, incomingFocus));
    }
  }, [incoming?.id, incomingFocus, !!st]);
  const folderRequest = useRef<Row|null>(null);
  async function revealFolder(target:Row){
    const fresh = await endpoint("views?view="+encodeURIComponent(target.view));
    const path=pathTo(target.id,fresh.nodes);
    if(!path.length) throw new Error(tr("目录不存在或已移除"));
    const expanded={...getView(target.view).expanded,
      ...Object.fromEntries(path.slice(0,-1).map(p=>[p.id,true]))};
    browseScheme(target.view);
    changeView(target.view,target.id);
    setTreeResult({view:target.view,data:fresh});
    clearTimeout(debounce.current);
    Input(""); Q(""); Off(0); F({}); Recursive(true); Expand(expanded);
    saveView(target.view,{expanded,node:target.id,path:path.map(p=>p.id),q:"",filter:{},recursive:true});
    showDirectory(true);
    requestAnimationFrame(()=>scrollBox.current?.querySelector('[aria-current="location"]')?.scrollIntoView({block:"nearest"}));
  }
  useEffect(()=>{
    const target=incomingFocus?.folderTarget;
    if(!st||!target||target===folderRequest.current)return;
    folderRequest.current=target;
    act(()=>revealFolder(target));
  },[!!st,incomingFocus?.folderTarget]);
  useEffect(()=>{
    const target=incomingFocus?.entryTarget;
    if(!st||!target||target===folderRequest.current)return;
    folderRequest.current=target;
    revealInLibrary(target.id);
  },[!!st,incomingFocus?.entryTarget]);
  function commitQuery(value: string) {
    clearTimeout(debounce.current);
    if (value !== q) {
      Q(value);
      Off(0);
    }
    saveView(view, { q: value });
  }
  function typeQuery(value: string) {
    setRevealWork("");
    Input(value);
    clearTimeout(debounce.current);
    if (!composing.current)
      debounce.current = setTimeout(() => commitQuery(value), 180);
  }
  useEffect(() => () => clearTimeout(debounce.current), []);
  function loadView(v: string, n: string, pref: Row) {
    clearTimeout(debounce.current);
    V(v);
    N(n);
    Off(0);
    Input(pref.q || "");
    Q(pref.q || "");
    F(pref.filter || {});
    Sort(
      ["role", "reading"].includes(pref.sort)
        ? "updated"
        : pref.sort || "updated",
    );
    Recursive(pref.recursive ?? layoutRef.current.recursive ?? true);
  }
  function browseScheme(v: string) {
    if (v === browseView) return;
    if (scrollBox.current?.clientHeight)
      saveView(browseView, { scroll: scrollBox.current.scrollTop });
    BrowseView(v);
    remember(ui.key + ":folder-scheme", v);
    Expand(getView(v, layoutRef.current).expanded || {});
    setDropTarget("");
  }
  function pathTo(id: string, nodes: Row[] = tree?.nodes || []) {
    const byId = new Map(nodes.map((r) => [r.id, r]));
    const path: Row[] = [];
    for (let n = byId.get(id); n && !path.includes(n); n = byId.get(n.parent))
      path.unshift(n);
    return path;
  }
  function changeView(v: string, requested?: string, keepReader = false) {
    setRevealWork("");
    const switching = v !== view;
    const pref = getView(v, l);
    const n = requested ?? (switching ? pref.node || "" : "");
    saveView(view, {
      q: input,
      filter,
      sort,
      recursive,
    });
    if (switching) loadView(v, n, pref);
    else {
      N(n);
      Off(0);
    }
    const path = pathTo(
      n,
      v === browseView ? tree?.nodes : catalogTree?.nodes,
    ).map((x) => x.id);
    saveView(v, {
      node: n,
      path,
      ...(!switching && selectedNode
        ? { intents: { ...pref.intents, [node]: intent } }
        : {}),
    });
    if (!keepReader) ui.target(catalogTargets(v, n));
    safe({
      op: "layout",
      layout: { ...(!keepReader && { screen: "catalog" }), view: v, node: n },
    });
  }
  useEffect(() => {
    if (
      applied.current &&
      treeResult?.view === view &&
      treeResult.data.view !== view
    )
      changeView(treeResult.data.view, "", !!reader);
  }, [treeResult, view]);
  useEffect(() => {
    if (
      applied.current &&
      otherTree?.requested === browseView &&
      otherTree.data.view !== browseView
    )
      browseScheme(otherTree.data.view);
  }, [otherTree, browseView]);
  useEffect(() => {
    if (!applied.current || !catalogTree) return;
    const pref = getView(view, l);
    if (node && !selectedNode) {
      changeView(
        view,
        [...(pref.path || [])]
          .reverse()
          .find((id) => catalogTree.nodes.some((n) => n.id === id)) || "",
      );
      return;
    }
    saveView(view, {
      node,
      path: pathTo(node, catalogTree.nodes).map((n) => n.id),
      intents: { ...pref.intents, [node]: intent },
      q,
      filter,
      sort,
      recursive,
    });
  }, [catalogTree, node, view, q, filter, sort, recursive, !!st]);
  useEffect(() => {
    function kb(e: KeyboardEvent) {
      const el = e.target as HTMLElement;
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        composing.current ||
        el.closest(
          "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=combobox],[role=dialog],.modal",
        )
      )
        return;
      if (e.key === "/" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        search.current?.focus();
      }
      if (e.key === "Escape") {
        if (mod) M("");
        else if (l.focus && !ui.menu)
          safe({ op: "layout", layout: { focus: false } });
      }
      if (e.altKey && (e.code === "KeyF" || e.key.toLowerCase() === "f")) {
        e.preventDefault();
        safe({ op: "layout", layout: { focus: !l.focus } });
      }
    }
    window.addEventListener("keydown", kb);
    return () => window.removeEventListener("keydown", kb);
  }, [l.focus, mod, ui.menu]);
  function readerContext(tab: Row, pane: string, page?: number) {
    const comparison = !!(l.compare && right);
    const sources: [Row, string][] = comparison
      ? [
          [left, panes[0]],
          [right, panes[1]],
        ]
      : [[tab, pane]];
    const location = { ...pos(tab, pane), ...(page != null && { page }) };
    return {
      asset_id: tab.asset,
      version_id: tab.version,
      work_id: tab.work,
      filename: tab.filename,
      version_label: tab.label,
      intent: tab.intent,
      comparison,
      location,
      originals: sources.map(([source]) => ({
        asset_id: source.asset,
        work_id: source.work,
        version_id: source.version,
        name: source.filename,
      })),
      assets: sources.map(([source]) => source.asset),
      filenames: sources.map(([source]) => source.filename),
      locations: Object.fromEntries(
        sources.map(([source, side]) => [
          source.asset,
          side === pane ? location : pos(source, side),
        ]),
      ),
    };
  }
  const ctx: any = {
    catalog_query: criteria,
    screen: {
      view, node, sidebar_view: browseView, sidebar_node: browseView === view ? node : "",
      list: {sort, descending: columns.pref.descending, offset, filter, recursive, intent},
      query: q, object: active?.work || (sel.length === 1 ? sel[0] : ""),
      detail: (l.focus ? ui.focusPanels?.details : ui.settings.opened) ? ui.settings.tabs.literature || "info" : "",
      active_pane: reader ? activePane : "",
      panes: reader ? panes.flatMap(pane => {
        const tab = tabs.find(t => t.id === l[pane]);
        if (!tab) return [];
        const at = pos(tab, pane);
        return [{pane, asset: tab.asset, section: at.page ?? at.section ?? 0}];
      }) : [],
    },
    ...(sel.length && !reader ? { selected_ids: sel } : {}),
    get reader() { return active ? readerContext(active, activePane) : {}; },
  };
  const readerBinding = (tab: Row, pane: string) =>
    [ui.library, "reader", pane, tab.id, tab.intent].join(":");
  const binding = active
    ? readerBinding(active, activePane)
    : [ui.library, "catalog", view, node, intent].join(":");
  const [object] = useLoad(
    () => (active ? api("objects/" + active.work) : Promise.resolve(null)),
    [active?.work, rev, counter],
  );
  const change = () => {
    C((x) => x + 1);
    refresh();
  };
  function hint(w: string) {
    act(async () => {
      if (reader) await layout({ screen: "catalog" });
      resource.commit([w], w, w);
      ui.tab("info");
      M("");
    });
  }
  function setPending(v: any) {
    Pending((x) => ({ ...x, [binding]: v }));
  }
  function transferItems(works: string[]): WorkTransfer {
    return {
      library: ui.library,
      source: { view, node, recursive },
      works: [...new Set(works)],
    };
  }
  function copyItems(works: string[], mode: TransferMode) {
    if (!works.length) return;
    setClipboard({ items: transferItems(works), mode });
    Receipt({
      notice:
        mode === "copy"
          ? "已复制 {n} 篇，可粘贴到目录"
          : "已剪切 {n} 篇，请粘贴到目标目录",
      n: works.length,
    });
  }
  async function fileItems(
    items: WorkTransfer,
    target: string,
    mode: TransferMode,
  ) {
    const result = await endpoint("transfers", "POST", {
      library_id: items.library,
      source: items.source,
      target,
      mode,
      works: items.works,
    });
    if (result.removed?.length) {
      const { view: sourceView, node: sourceNode } = items.source;
      const scope = "catalog:" + sourceView + ":" + sourceNode;
      const pick = ui.getPick(scope);
      const removed = new Set(result.removed);
      const ids = pick.ids.filter((id) => !removed.has(id));
      if (ids.length !== pick.ids.length) {
        ui.pick(scope, {
          ids,
          focus: removed.has(pick.focus) ? ids.at(-1) || "" : pick.focus,
          anchor: removed.has(pick.anchor) ? ids[0] || "" : pick.anchor,
        });
        const layout = stateRef.current?.layout;
        if (
          layout?.screen !== "reader" &&
          layout?.view === sourceView &&
          layout.node === sourceNode
        )
          ui.target(catalogTargets(sourceView, sourceNode));
      }
    }
    Receipt({
      ...result,
      notice: result.transferred
        ? mode === "move"
          ? "已移动 {n} 篇文献"
          : "已复制 {n} 篇文献"
        : "条目已在目标目录中",
      n: result.transferred,
    });
    if (result.applied) change();
  }
  function pasteInto(target: string) {
    if (!clipboard || !target) return;
    const entry = clipboard;
    act(async () => {
      await fileItems(entry.items, target, entry.mode);
      if (entry.mode === "move")
        setClipboard((current) => (current === entry ? null : current));
    });
  }
  function endDrag() {
    setDraggedTab("");
    setGroupDrop("");
    setDragged(null);
    setDropTarget("");
    setDragExpanded([]);
  }
  function fileOver(e: React.DragEvent, target: string) {
    if (hasWorkDrag(e.dataTransfer) || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setFileHover(target);
  }
  async function importFiles(files: File[], folder: string) {
    if (!files.length) return;
    setImporting(n => n + 1);
    const failures: string[] = [];
    let count = 0;
    try {
      for (const file of files) {
        try {
          const result = await api("imports", "POST", {
            name: file.name, base64: await asBase64(file),
            library_id: ui.library, folder: folder || undefined,
            idempotency_key: crypto.randomUUID(),
          });
          count += result.count;
        } catch (err) { failures.push(file.name + " · " + tr(err.message)); }
      }
      Receipt({ notice: "已入库 {n} 条文献", n: count, errors: failures });
      if (count) change();
    } finally { setImporting(n => n - 1); }
  }
  function dropFiles(e: React.DragEvent, folder: string) {
    if (hasWorkDrag(e.dataTransfer) || !e.dataTransfer.types.includes("Files")) return false;
    e.preventDefault();
    e.stopPropagation();
    setFileHover("");
    void importFiles(Array.from(e.dataTransfer.files), folder);
    return true;
  }
  function attachDrop(e: React.DragEvent) {
    if (!hasWorkDrag(e.dataTransfer)) return;
    e.preventDefault();
    const items = readWorkDrag(e.dataTransfer, ui.library);
    endDrag();
    if (items) {
      showAI(true);
      setPending({ libraryWorks: items.works, sourceNode: items.source.node });
    }
  }
  async function source(o: any, at?: any) {
    if (o.kind === "anchor") {
      const a = await endpoint("anchors/" + o.id);
      if (a.target) await read(a.target.work_id, a.target.asset_id, a.target);
      else {
        Res(a);
        M("anchor");
      }
    } else if (o.kind === "work") await read(o.id, at?.asset_id, at);
    else open(o, at);
  }
  async function batch(ops: any[], ids?: string[], query = criteria) {
    const b = await endpoint("batches", "POST", {
      catalog_query: ids
        ? { ...query, q: "", filter: {}, recursive: true }
        : query,
      ...(ids ? { selected_ids: ids } : {}),
    });
    const r = await endpoint("batches/" + b.id + "/apply", "POST", {
      operations: ops,
    });
    if (!r.change_id && !r.applied && !r.skipped?.length) return r;
    Receipt(r);
    change();
    M("");
    return r;
  }
  function chooseCmd(
    action: string,
    id = action === "add" && view !== browseView ? "" : node,
  ) {
    CmdNode(id);
    Op(action);
    FieldValue("");
    Dest("");
    M("directory");
  }
  const dirRequested = l.focus
      ? !!ui.focusPanels?.directory
      : (pendingPanels.dir ?? l.dir ?? !narrow),
    aiVisible = l.focus
      ? !!ui.focusPanels?.assistant
      : (pendingPanels.assistant ?? l.assistant ?? !narrow),
    dirVisible = dirRequested && !(narrow && aiVisible),
    schemes: Row[] = treeResult?.data.views || [],
    activeView = schemes.find((x) => x.id === browseView);
  const renameScheme: RenameTitle = anchor => {
    if (!activeView) return;
    const { id, rev } = activeView;
    editTitle({
      anchor, value: viewName(activeView), label: tr("重命名分类标准"),
      save: title => batch([{op: "rename_view", view: id, rev, title}], [],
        {...criteria, view: id, node: null}),
    });
  };
  const selectedPath = view === browseView ? pathTo(node) : [];
  useLayoutEffect(() => {
    ui.setFocusPanels(l.focus ? {} : null);
    return () => ui.setFocusPanels(null);
  }, [!!l.focus, ui.library, ui.setFocusPanels]);
  function persistPanels(patch: typeof pendingPanels) {
    const write = ++panelWrite.current;
    setPendingPanels((previous) => ({ ...previous, ...patch }));
    act(async () => {
      try {
        await command({ op: "layout", layout: patch });
      } finally {
        if (panelWrite.current === write) setPendingPanels({});
      }
    });
  }
  function showDirectory(visible: boolean) {
    if (l.focus) {
      ui.revealPanel("directory", visible);
      if (narrow && visible) ui.revealPanel("assistant", false);
    } else
      persistPanels({
        dir: visible,
        ...(narrow && visible && { assistant: false }),
      });
  }
  function showAI(visible: boolean) {
    if (l.focus) ui.revealPanel("assistant", visible);
    else persistPanels({ assistant: visible });
  }
  useLayoutEffect(() => {
    if (tree && dirVisible && scrollBox.current)
      scrollBox.current.scrollTop = getView(browseView).scroll || 0;
  }, [browseView, !!tree, dirVisible]);
  function menuAt(
    origin: HTMLElement,
    actions,
    point?: { clientX: number; clientY: number },
  ) {
    const rect = origin.getBoundingClientRect();
    ui.setMenu({
      origin,
      actions,
      x: point?.clientX ?? rect.left,
      y: point?.clientY ?? rect.bottom,
    });
  }
  function moveFolder({source, target, placement}: FolderMove) {
    const parent = placement === "inside" ? target?.id : target?.parent;
    const openPath = pathTo(parent).map(n => n.id);
    act(async () => {
      const result = await batch([{
        op: "reparent", node: source.id, rev: source.rev, parent: parent || null,
        target_rev: target?.rev, ...(placement !== "inside" && {[placement]: target.id}),
      }], [], {library_id: ui.library, view: source.view, node: null});
      if (result.applied) Receipt({...result, notice: "已移动目录"});
      if (openPath.length) {
        const next = {...getView(source.view).expanded, ...Object.fromEntries(openPath.map(id => [id, true]))};
        Expand(next);
        saveView(source.view, {expanded: next});
      }
    });
  }
  function folderMenu(
    origin: HTMLElement,
    id: string,
    point?: React.MouseEvent,
  ) {
    const folder = tree?.nodes.find((n) => n.id === id);
    const ops = folder
      ? [
          ["create", "新建下级目录"],
          ["rename", "重命名当前目录"],
          ["lock", "锁定目录名称"],
          ["reparent", "移动目录"],
          ["delete", "删除目录"],
        ]
      : [
          ["create", "新建目录"],
          ["smart", "保存智能目录"],
        ];
    menuAt(
      origin,
      [
        {label:linksLabel(),run:()=>setFolderLinks({view:browseView,node:id})},
        ...(!id && activeView ? [{
          label: tr("重命名分类标准"),
          run: () => renameScheme(atButton(origin, point)),
        }] : []),
        ...(clipboard && folder
          ? [{ label: tr("粘贴到此目录"), run: () => pasteInto(id) }]
          : []),
        ...ops.map(([op, title]) => ({
          label: tr(title),
          run: () => {
            if (op === "delete") {
              const subtree = tree.nodes.filter(n => pathTo(n.id).some(p => p.id === id)).map(n => n.id);
              setDeletingFolder({folder, subtree});
            } else chooseCmd(op, id);
          },
        })),
      ],
      point,
    );
  }
  function treeRows(
    parent: string | null,
    depth = 0,
    prefix: string[] = [],
  ): React.ReactNode {
    return tree?.nodes
      .filter((n) => n.parent === parent)
      .map((n) => {
        const name = folderName(n),
          path = [...prefix, name],
          hasChildren = tree.nodes.some((child) => child.parent === n.id),
          isCurrent = n.id === node && view === browseView,
          isOpen =
            (revealedParents.has(n.id) && !foldedHints.current.has(n.id)) ||
            dragExpanded.includes(n.id) ||
            (expanded[n.id] ??
              selectedPath.some((a) => a.id === n.id && a.id !== node)),
          count = commonFolders.has(n.id) ? inspected.length : 0,
          membershipText = count
            ? tr("此目录已有 {n} / {total} 篇所选文献", {
                n: count,
                total: inspected.length,
              })
            : undefined;
        return (
          <React.Fragment key={n.id}>
            <div
              className={"tree-row " + (isCurrent ? "current" : "")}
              data-node={n.id}
              draggable
              data-folder-placement={folderDrag.landing?.id === n.id ? folderDrag.landing.placement : undefined}
              onDragStart={e => folderDrag.start(e, n, name)}
              onDragEnd={folderDrag.end}
              data-membership={count ? "all" : undefined}
              data-drop-target={dropTarget === n.id || fileHover === n.id || undefined}
              onDragOver={(e) => {
                if (folderDrag.handle(e, n)) return;
                fileOver(e, n.id);
                if (!hasWorkDrag(e.dataTransfer)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = e.metaKey ? "move" : "copy";
                setDropTarget(n.id);
              }}
              onDragLeave={(e) => {
                if (folderDrag.source) folderDrag.leave(e, n.id);
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setFileHover(current => current === n.id ? "" : current);
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setDropTarget((current) => (current === n.id ? "" : current));
              }}
              onDrop={(e) => {
                if (folderDrag.handle(e, n)) return;
                if (dropFiles(e, n.id)) return;
                if (!hasWorkDrag(e.dataTransfer)) return;
                e.preventDefault();
                const items = readWorkDrag(e.dataTransfer, ui.library);
                const mode = e.metaKey ? "move" : "copy";
                endDrag();
                if (items) act(() => fileItems(items, n.id, mode));
              }}
              onKeyDown={(e) => {
                if (
                  clipboard &&
                  (e.metaKey || e.ctrlKey) &&
                  e.key.toLowerCase() === "v"
                ) {
                  e.preventDefault();
                  pasteInto(n.id);
                }
              }}
              {...treeLevel(depth, 2)}
              onContextMenu={(e) => {
                e.preventDefault();
                folderMenu(
                  e.currentTarget.querySelector(".tree-name")!,
                  n.id,
                  e,
                );
              }}
            >
              {hasChildren ? (
                <button
                  className="tree-chevron"
                  aria-expanded={isOpen}
                  aria-label={tr(isOpen ? "折叠 {name}" : "展开 {name}", {
                    name,
                  })}
                  onClick={() => {
                    if (isOpen && revealedParents.has(n.id))
                      foldedHints.current.add(n.id);
                    else foldedHints.current.delete(n.id);
                    const next = { ...expanded, [n.id]: !isOpen };
                    Expand(next);
                    saveView(browseView, { expanded: next });
                  }}
                >
                  {isOpen ? <ChevronDown /> : <ChevronRight />}
                </button>
              ) : (
                <span aria-hidden="true" />
              )}
              <button
                className="tree-name"
                data-folder-label
                translate="no"
                aria-description={membershipText}
                aria-current={isCurrent ? "location" : undefined}
                aria-label={path.join(" / ") + " · " + workCount(n.count)}
                onClick={() => changeView(browseView, n.id)}
                onKeyDown={(e) => {
                  if (
                    e.key === "ContextMenu" ||
                    (e.shiftKey && e.key === "F10")
                  ) {
                    e.preventDefault();
                    folderMenu(e.currentTarget, n.id);
                  }
                }}
              >
                {name}
              </button>
              <small className="tree-count">{n.count}</small>
              <button
                type="button"
                className="folder-actions"
                title={tr("目录操作")}
                aria-label={tr("{name} 的目录操作", { name })}
                onClick={(e) => folderMenu(e.currentTarget, n.id)}
              >
                <Ellipsis size={14} aria-hidden="true" />
              </button>
            </div>
            {hasChildren && isOpen && treeRows(n.id, depth + 1, path)}
          </React.Fragment>
        );
      });
  }
  function revealInLibrary(work: string) {
    changeView(view, "");
    clearTimeout(debounce.current);
    Q("");
    Input("");
    F({});
    saveView(view, { node: "", q: "", filter: {} });
    setRevealWork(work);
  }
  function showFiles(
    work: string,
    resolution: Row,
    onAsset?: (asset: string) => Promise<void>,
    onSkip?: () => void,
  ) {
    Res({ ...resolution, onAsset, onSkip });
    Sub(work);
    AttachmentVersion(resolution.asset?.version || "");
    M("files");
  }
  async function revealLocally(asset: string) {
    await endpoint("assets/" + asset + "/reveal", "POST", {});
  }
  async function savePdf(asset: string) {
    const result = await endpoint("assets/" + asset + "/save-pdf", "POST");
    if (result.saved) Receipt({ notice: "PDF 已保存" });
  }
  async function resolveOriginal(
    work: string,
    onAsset: (asset: string) => Promise<void>,
    pdfOnly = false,
  ) {
    const resolution = await endpoint("resolve", "POST", {
      work,
      node: node || undefined,
    });
    if (pdfOnly) {
      const choices = resolution.choices.filter(a => a.readable && /\.pdf$/i.test(a.filename));
      if (!choices.length) throw new Error(tr("没有可保存的 PDF 原件"));
      const chosen = choices.find(a => a.id === resolution.asset?.id) || (choices.length === 1 && choices[0]);
      if (chosen) await onAsset(chosen.id);
      else showFiles(work, { status: "choose", choices, pdfOnly }, onAsset);
    } else if (resolution.status === "ready") await onAsset(resolution.asset.id);
    else showFiles(work, resolution, onAsset);
  }
  async function groupWorks(items: WorkTransfer, group: string) {
    const payload = {
      op: "group_add_works",
      group,
      node: items.source.node || undefined,
      intent,
    };
    const result = await command({ ...payload, works: items.works });
    const pending = result.unresolved || [];
    function choose(index: number) {
      const next = pending[index];
      if (!next) return;
      showFiles(
        next.work,
        next.resolution,
        async (asset) => {
          await command({
            ...payload,
            works: [next.work],
            assets: { [next.work]: asset },
          });
          choose(index + 1);
        },
        index + 1 < pending.length ? () => choose(index + 1) : undefined,
      );
    }
    choose(0);
  }
  function groupDrag(e: React.DragEvent, group: string, target?: Row) {
    const tab = e.dataTransfer.types.includes("text/tab");
    if (!tab && (!group || !hasWorkDrag(e.dataTransfer))) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = tab ? "move" : "copy";
    if (e.type === "dragover") {
      setGroupDrop(group);
      return;
    }
    e.stopPropagation();
    const id = e.dataTransfer.getData("text/tab");
    endDrag();
    if (tab) {
      if (!tabs.some((t) => t.id === id) || target?.id === id) return;
      if (target) {
        const box = e.currentTarget.getBoundingClientRect();
        safe({
          op: "move",
          tab: id,
          target: target.id,
          after: e.clientX >= box.left + box.width / 2,
        });
      } else safe({ op: "group_tab", tab: id, group });
    } else {
      const items = readWorkDrag(e.dataTransfer, ui.library);
      if (items) act(() => groupWorks(items, group));
    }
  }
  function openInNewPane(t: Row) {
    const source =
      l[activePane] === t.id
        ? activePane
        : panes.find((side) => l[side] === t.id);
    safe({
      op: "split",
      tab: t.id,
      position: source ? pos(t, source) : t.position,
    });
  }
  function prepare(t: Row) {
    if (active?.id === t.id || !/\.pdf$/i.test(t.filename)) return;
    const page = pos(t, activePane).page || 0;
    void import("./ArticleReader").then(m => m.prepareLibraryPdf(t.asset, page, t.size)).catch(() => {});
  }
  function tabMenu(
    t: Row,
    origin: HTMLElement,
    point?: { clientX: number; clientY: number },
  ) {
    const selection = new Set(strip.selectedIds(t.id));
    const assets = new Set(tabs.filter(tab => selection.has(tab.id)).map(tab => tab.asset));
    menuAt(
      origin,
      [
        { label: tr("在新窗口打开"), navigation: true, run: () => openInNewPane(t) },
        { label: tr("发送到 AI 对话"), run: () => {
          setPending({ originals: tabs.filter(tab => selection.has(tab.id)).map(tab => ({
            asset_id:tab.asset, work_id:tab.work, version_id:tab.version, name:tab.filename,
          })) });
          showAI(true);
        } },
        ...shareActions(Array.from(assets, id => ({kind: "asset", id}))),
        ...strip.actions(origin, point, t),
        {
          label: tr("在文件夹中显示"),
          run: () => act(() => revealLocally(t.asset)),
        },
        ...(/\.pdf$/i.test(t.filename) ? [{
          label: tr("将 PDF 另存为…"),
          run: () => act(() => savePdf(t.asset)),
        }] : []),
        { label: tr("在总馆藏中打开"), run: () => revealInLibrary(t.work) },
        ...(panes.length === 2 &&
        left.asset !== right.asset &&
        panes.some((side) => l[side] === t.id)
          ? [
              {
                label: tr(l.compare ? "结束比较" : "比较两份来源"),
                run: () =>
                  safe({ op: "layout", layout: { compare: !l.compare } }),
              },
            ]
          : []),
        { label: tr("关闭标签"), run: () => safe({ op: "close", tab: t.id }) },
      ],
      point,
    );
  }
  const actions = {
    prepare, tabMenu, groupDrag, grab: readingDock.grab,
    close: (id: string) => safe({ op: "close", tab: id }),
    choose(e: React.MouseEvent, t: Row) {
      if (strip.select(e, t.id)) return;
      if (!e.detail) prepare(t);
      clickTab(t);
    },
  };
  const gestures = useRef(actions);
  useLayoutEffect(() => { gestures.current = actions; });
  const pickedTabs = React.useMemo(() => new Set(strip.chosen), [strip.chosen]);
  const closeLabel = tr("关闭标签");
  function tabButton(t: Row, groupColor?: string) {
    return <ReadingTab key={t.id} tab={t} active={active?.id === t.id}
      picked={pickedTabs.has(t.id)} groupColor={groupColor}
      over={!!t.group_id && groupDrop === t.group_id} close={closeLabel}
      gestures={gestures} />;
  }
  function focusPane(side: string) {
    safe({ op: "activate_pane", pane: side });
  }
  function readerPane(t: Row, side: string) {
    return (
      <div
        className={"reader-pane " + (activePane === side ? "active" : "")}
        key={side}
        data-pane={side}
        onFocusCapture={(e) => {
          if (!(e.target as Element).closest("[data-close-pane]"))
            focusPane(side);
        }}
        onPointerDownCapture={(e) => {
          if (!(e.target as Element).closest("[data-close-pane]"))
            focusPane(side);
        }}
      >
        <PaneHandoff target={t.id} />
        <React.Suspense fallback={<p>{tr("打开原件…")}</p>}>
          <PositionedArticle
            key={t.id}
            tab={t}
            savePdf={() => act(() => savePdf(t.asset))}
            closePane={
              panes.length > 1
                ? () => safe({ op: "close_pane", pane: side })
                : undefined
            }
            position={() => pos(t, side)}
            changePosition={(v, redraw) => setPosition(t, side, v, redraw)}
            focus={focuses[t.id + ":" + side]}
            selection={pending[readerBinding(t, side)] || {}}
            onPick={(v, image?: string) => {
              const key = readerBinding(t, side);
              if (!v) {
                Pending((x) =>
                  x[key]?.locator?.asset_id === t.asset && !x[key]?.consent
                    ? { ...x, [key]: { clearLocator: t.asset } }
                    : x,
                );
                return;
              }
              Pending((x) => ({
                ...x,
                [key]: {
                  text: v.quote || "", locator: v, consent: false, image,
                  origin: { obj: { id: t.work, title: t.title }, context: {
                    ...ctx, reader: readerContext(t, side, v.pdf_page_index),
                  } },
                },
              }));
            }}
            ask={(v) => {
              const clip = {
                ...v,
                origin: {
                  obj: { id: t.work, title: t.title },
                  context: {
                    ...ctx,
                    reader: readerContext(t, side, v.locator?.pdf_page_index),
                  },
                },
              };
              Pending((x) => ({ ...x, [readerBinding(t, side)]: clip }));
              showAI(true);
            }}
            act={act}
            refresh={change}
            openOther={() =>
              act(async () => {
                const r = await endpoint("resolve", "POST", {
                  work: t.work,
                  version: t.version,
                });
                const pdf = r.choices.find(
                  (a) =>
                    a.filename.toLowerCase().endsWith(".pdf") &&
                    a.version === t.version,
                );
                if (pdf) await read(t.work, pdf.id, undefined, side);
                else hint(t.work);
              })
            }
          />
        </React.Suspense>
      </div>
    );
  }
  const chatOnly = phone && aiVisible;
  const directoryToggle = (
    <PanelSwitch controls="literature-folders" expanded={dirVisible}
      className="edge-directory" label={tr(dirVisible ? "收起文献目录" : "展开文献目录")}
      onClick={() => showDirectory(!dirVisible)}>
      {dirVisible ? <PanelLeftClose size={15} /> : <FolderTree size={15} />}
    </PanelSwitch>
  );
  const assistantToggle = (
    <AssistantToggle
      controls="literature-assistant"
      expanded={aiVisible}
      onClick={() => showAI(!aiVisible)}
      onDragOver={(e) => {
        if (hasWorkDrag(e.dataTransfer)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={attachDrop}
    />
  );
  if (!st) return readerLoadError ? <ErrorLine text={readerLoadError} /> : <div data-opening="true" aria-busy="true" />;
  return (
    <div
      className={"literature-desk " + (l.focus ? "is-focused" : "")}
      data-opening={dirVisible && !tree && !browseError && !te}
      style={
        {
          "--left-width": (l.leftWidth || 224) + "px",
          "--right-width": Math.max(240, l.rightWidth || 352) + "px",
          "--tools-width": (l.toolsWidth || 290) + "px",
        } as any
      }
    >
      {titlePopup}
      <AiPermissions {...permissions} initialView={browseView} schemes={schemes}
        recursive={recursive} refresh={change} />
      <div className="desk-body">
        {reader &&
          !l.focus &&
          searchActions &&
          createPortal(assistantToggle, searchActions)}
        <aside
          className="dir-panel"
          id="literature-folders"
          hidden={!dirVisible}
          aria-label={tr("目录")}
        >
          <ThemeSidebar />
          <div className="dir-heading folder-heading">
            <label className="scheme-picker" title={tr("切换分类标准")}>
              <Layers2 size={15} aria-hidden="true" />
              <select
                aria-label={tr("切换分类标准")}
                title={viewName(activeView)}
                {...(activeView ? renameActions(renameScheme) : {})}
                value={browseView}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next === "__create__") chooseCmd("create_view", "");
                  else if (next === "rename_view") renameScheme(atButton(e.currentTarget));
                  else if (next === "delete_view" && activeView) setSchemeToDelete(activeView);
                  else browseScheme(next);
                }}
              >
                {!schemes.some((scheme) => scheme.id === browseView) && (
                  <option value={browseView}>
                    {tr(browseView ? "分类标准" : "暂无分类标准")}
                  </option>
                )}
                {schemes.map((scheme) => (
                  <option key={scheme.id} value={scheme.id} translate="no">
                    {viewName(scheme)}
                  </option>
                ))}
                <option value="__create__">+ {tr("新建分类标准")}…</option>
                {activeView && <option value="rename_view">{tr("重命名分类标准")}…</option>}
                {activeView && <option value="delete_view">{tr("删除分类标准")}…</option>}
              </select>
              <ChevronDown size={13} aria-hidden="true" />
            </label>
            <Tool icon={Link2} label={linksLabel()} action={()=>setFolderLinks({view:browseView,node:view===browseView?node:""})}/>
            {activeView && <Tool
              icon={FolderPlus}
              label={tr("新建目录")}
              action={() => chooseCmd("create", "")}
            />}
            {dirVisible && directoryToggle}
          </div>
          <div
            className="tree-scroll"
            ref={scrollBox}
            aria-label={viewName(activeView)}
            onDragOver={e => folderDrag.handle(e, null)}
            onDrop={e => folderDrag.handle(e, null)}
            onDragLeave={e => { if (folderDrag.source) folderDrag.leave(e, ""); }}
            onScroll={(e) => {
              if (e.currentTarget.clientHeight)
                saveView(browseView, { scroll: e.currentTarget.scrollTop });
            }}
            onContextMenu={(e) => {
              if (e.target !== e.currentTarget) return;
              e.preventDefault();
              folderMenu(e.currentTarget, "", e);
            }}
          >
            <ErrorLine text={browseError || membershipError} />
            {!tree && !browseError ? (
              <small className="scheme-empty" role="status">
                {tr("正在读取…")}
              </small>
            ) : tree?.nodes.length ? (
              treeRows(null)
            ) : (
              <small className="scheme-empty">{tr("暂无目录")}</small>
            )}
            {folderDrag.source && <div className="folder-root-drop"
              data-active={folderDrag.landing?.id === "" || undefined}>{tr("移到此分类的顶层")}</div>}
            {dirVisible && <FolderNameHint key={browseView} />}
          </div>
          {dragged && (
            <small className="scheme-empty folder-drop-hint">
              {tr("拖动复制 · 按住 ⌘ 移动")}
            </small>
          )}
        </aside>
        {dirVisible && (
          <Divider
            side="left"
            width={l.leftWidth || 224}
            save={(w) => layout({ leftWidth: w })}
          />
        )}
        <div className="desk-main">
          <ReadingTabs
            focus={!!l.focus}
            assistant={assistantToggle}
            manager={strip.manager}
            stripRef={strip.stripRef}
            onContextMenu={strip.context}
            onDragLeaveGroup={() => setGroupDrop("")}
          >
            {reader && !dirVisible && directoryToggle}
            <button
              className={!reader ? "catalog-tab current" : "catalog-tab"}
              onPointerEnter={() => requestCatalog(true)}
              onFocus={() => requestCatalog(true)}
              onClick={() => {
                safe({ op: "layout", layout: { screen: "catalog" } });
              }}
            >
              <LibraryBig size={14} />
              {tr("馆藏")}
            </button>
            {strip.render(tabButton, readingDock.grab)}
          </ReadingTabs>
          <PdfEntry pdf={!!active && /\.pdf$/i.test(active.filename)}>
          {!reader && (
            <div className="catalog-toolbar">
              <div className="library-actions">
                {!dirVisible && directoryToggle}
                <button
                  type="button"
                  className="library-home"
                  {...renameActions(renameLibrary)}
                  aria-label={libraryLabel}
                  title={libraryName ? libraryLabel + " · " + tr("全部文献") : tr("全部文献")}
                  onClick={() => changeView(browseView, "")}
                >
                  <LibraryBig size={16} aria-hidden="true" />
                  <span>{libraryLabel}</span>
                </button>
                <button
                  type="button"
                  className={
                    "catalog-view-button" +
                    (Object.keys(filter).length ? " active" : "")
                  }
                  aria-label={tr("显示选项")}
                  aria-haspopup="dialog"
                  title={tr("显示选项")}
                  onClick={() => M("columns")}
                >
                  <Settings2 size={15} aria-hidden="true" />
                  <span>{tr("显示")}</span>
                  {Object.keys(filter).length > 0 && (
                    <span
                      className="catalog-filter-indicator"
                      aria-label={tr("筛选已启用")}
                    />
                  )}
                </button>
              </div>
              <div className="catalog-query">
                <div className="catalog-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    ref={search}
                    aria-label={tr("搜索馆藏")}
                    placeholder={tr("搜索文献、全文与笔记…")}
                    value={input}
                    onChange={(e) => typeQuery(e.target.value)}
                    onCompositionStart={() => {
                      composing.current = true;
                      clearTimeout(debounce.current);
                    }}
                    onCompositionEnd={(e) => {
                      composing.current = false;
                      typeQuery(e.currentTarget.value);
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !composing.current &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229
                      )
                        commitQuery(e.currentTarget.value);
                    }}
                  />
                  <kbd>/</kbd>
                </div>
                {!l.focus && assistantToggle}
              </div>
              <div className="bulk-bar" aria-live="polite">
                {sel.length > 0 && (
                  <>
                    <button
                      className="selection-menu"
                      aria-label={
                        tr("条目操作") +
                        " · " +
                        tr("已选 {n} 项", { n: sel.length })
                      }
                      title={tr("已选 {n} 项", { n: sel.length })}
                      onClick={(e) =>
                        resource.showMenu(
                          resource.items([
                            sel.includes(resource.state.focus)
                              ? resource.state.focus
                              : sel[0],
                          ])[0],
                          e.currentTarget,
                        )
                      }
                    >
                      <span>{tr("已选 {n} 项", { n: sel.length })}</span>
                      <ChevronDown size={12} />
                    </button>
                    <button
                      title={tr("取消选择")}
                      aria-label={tr("取消选择")}
                      onClick={() => Sel([])}
                    >
                      <X size={13} />
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          <div className="desk-panes">
            <section
              ref={catalogPanel}
              className="desk-center"
              data-file-drop-label={fileHover === "catalog" ? tr("松开即可入库") : undefined}
              onDragOver={e => fileOver(e, "catalog")}
              onDragLeave={e => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setFileHover(current => current === "catalog" ? "" : current);
              }}
              onDrop={e => { dropFiles(e, node); }}
              onDragEnd={endDrag}
              onKeyDown={(e) => {
                if (
                  !(e.metaKey || e.ctrlKey) ||
                  !(e.target as HTMLElement).closest(".catalog-row")
                )
                  return;
                const key = e.key.toLowerCase();
                if ((key === "c" || key === "x") && sel.length) {
                  e.preventDefault();
                  copyItems(sel, key === "x" ? "move" : "copy");
                } else if (key === "v" && node && clipboard) {
                  e.preventDefault();
                  pasteInto(node);
                }
              }}
            >
              {reader ? (
                <ResizablePanes className="reading-area" storageKey={ui.key + ":reader-pane-widths"}
                  custom={readingDock.custom}
                  label={tr("调整并排窗口宽度")} tracks={readingDock.ordered.map(side => ({
                    id: side, content: readerPane(tabs.find(t => t.id === l[side]), side),
                  }))}/>
              ) : (
                <>
                  <ErrorLine text={err || te} />
                  <CatalogTable
                    rows={shown?.items || []}
                    stale={!!shown && !list}
                    select={resource}
                    sort={sort}
                    sortBy={(k) => {
                      columns.change({
                        descending:
                          k === sort ? !columns.pref.descending : false,
                      });
                      Sort(k);
                      Off(0);
                    }}
                    columnSettings={columns}
                    density={density}
                    sortStatus={statuses}
                    loading={!shown && !err && !te}
                    empty={
                      list ? (
                        <Empty
                          icon={node ? FolderOpen : LibraryBig}
                          title={
                            list.total
                              ? tr("当前范围没有匹配的文献")
                              : tr("从第一篇文献开始")
                          }
                          action={
                            <Button
                              onClick={
                                list.total
                                  ? () => {
                                      changeView(view);
                                      Input("");
                                      commitQuery("");
                                      F({});
                                    }
                                  : () => filePicker.current?.click()
                              }
                            >
                              {list.total ? tr("查看全部文献") : tr("选择文件")}
                            </Button>
                          }
                        >
                          {list.total
                            ? tr("调整目录或筛选条件可查看其他条目。")
                            : tr("把文章或书目文件拖到这里，也可以让 AI 帮你入库。")}
                        </Empty>
                      ) : null
                    }
                  />
                  <footer className="list-footer">
                    <span className="list-counts"><span>
                      {shown
                        ? shown.matched === 1
                          ? tr("1 项匹配")
                          : tr("{n} 项匹配", { n: shown.matched })
                        : "…"}
                    </span>
                    {shown &&
                      sel.some((id) => !shown.result_ids.includes(id)) && (
                        <small>
                          {tr("{n} 项不可见", {
                            n: sel.filter((id) => !shown.result_ids.includes(id))
                              .length,
                          })}
                        </small>
                      )}
                    </span>
                    <span className="list-details-control">{!chatOnly && <DetailsToggle />}</span>
                    <span className="list-pagination">
                    {shown && shown.matched > PAGE_SIZE && (
                      <>
                        <button
                          aria-label={tr("上一页")}
                          disabled={!list || !shown.offset}
                          onClick={() =>
                            Off(Math.max(0, shown.offset - PAGE_SIZE))
                          }
                        >
                          <ArrowLeft size={14} />
                        </button>
                        <span>
                          {shown.offset + 1}–{shown.offset + shown.items.length} /{" "}
                          {shown.matched}
                        </span>
                        <button
                          aria-label={tr("下一页")}
                          disabled={!list || shown.next == null}
                          onClick={() => Off(shown.next)}
                        >
                          <ArrowRight size={14} />
                        </button>
                      </>
                    )}</span>
                  </footer>
                </>
              )}
              {reader && !chatOnly && <DetailsToggle />}
            </section>
            {aiVisible && (
              <Divider
                side="right"
                width={Math.max(240, l.rightWidth || 352)}
                save={(w) => layout({ rightWidth: w })}
              />
            )}
            <div
              className="desk-ai"
              id="literature-assistant"
              hidden={!aiVisible}
            >
              {st && ui.library && (
                <Assistant
                  key={ui.library}
                  read={arrivalRead}
                  libraryId={ui.library}
                  context={ctx}
                  workspace="literature"
                  obj={
                    active && object?.id === active.work
                      ? object
                      : active
                        ? { id: active.work, title: active.title, data: {} }
                        : null
                  }
                  selection={pending[binding] || {}}
                  setSelection={setPending}
                  refresh={change}
                  rev={rev}
                  act={act}
                  open={(o, at) => act(() => source(o, at))}
                />
              )}
              {chatOnly && <DetailsToggle />}
            </div>
          </div>
          </PdfEntry>
        </div>
      </div>
      <input type="file" multiple hidden ref={filePicker} onChange={e => {
        const files = Array.from(e.target.files || []);
        e.target.value = "";
        void importFiles(files, node);
      }} />
      {mod === "files" && res.pdfOnly && (
        <Modal title={tr("选择要保存的 PDF")} close={() => M("")}>
          <div className="pdf-save-choices">
            {res.choices.map(a => (
              <button key={a.id} type="button" onClick={() => {
                M("");
                act(() => res.onAsset(a.id));
              }}>
                <FileText size={15} />
                <span>{a.filename}<small>{versionLabel(a.label)} · {a.sha.slice(0, 8)}</small></span>
              </button>
            ))}
          </div>
        </Modal>
      )}
      {mod === "files" && !res.pdfOnly && (
        <Modal
          title={res.status === "choose" ? tr("选择阅读版本") : tr("全文入口")}
          close={() => M("")}
        >
          <ResourceCollection
            local
            scope={"file-picker:" + subject}
            rows={(res.choices || []).map((a) => ({
              ...a,
              asset: a.id,
              kind: "asset",
              work: subject,
              title: a.filename,
            }))}
            open={(r) => {
              if (!r.readable) {
                acquiredAction.current = res.onAsset || null;
                M("acquire");
                return;
              }
              M("");
              act(() =>
                res.onAsset ? res.onAsset(r.id) : read(subject, r.id),
              );
            }}
            render={(r) => (
              <>
                <FileText size={14} />
                <span>{r.filename}</span>
                <small>
                  {versionLabel(r.label)}
                  {!r.readable && tr(" · 原件缺失")}
                </small>
              </>
            )}
          />
          <p>
            {res.status === "metadata_only"
              ? tr("此条目已入库，目前只有书目信息。")
              : res.status === "missing"
                ? tr("固定版本的原件缺失，可重新附加相同文件。")
                : tr("每个附件独立保存阅读位置。")}
          </p>
          <Button
            onClick={() => {
              acquiredAction.current = res.onAsset || null;
              M("acquire");
            }}
          >
            {tr("获取或附加全文")}
          </Button>
          {res.onSkip && <Button onClick={res.onSkip}>{tr("跳过此条")}</Button>}
          <Button onClick={() => hint(subject)}>{tr("查看文章信息")}</Button>
        </Modal>
      )}
      {mod === "acquire" && (
        <Acquire
          work={subject}
          initialVersion={attachmentVersion}
          close={() => {
            acquiredAction.current = null;
            M("");
          }}
          act={act}
          done={(asset?: string) => {
            change();
            M("");
            const next = acquiredAction.current;
            acquiredAction.current = null;
            act(async () => {
              if (!next) await read(subject, asset);
              else if (asset) await next(asset);
              else await resolveOriginal(subject, next);
            });
          }}
        />
      )}
      {mod === "anchor" && (
        <Modal title={tr("来源定位")} close={() => M("")}>
          <p>
            {res.status === "ambiguous"
              ? tr("此引句匹配多个位置，请核对原版本。")
              : tr("此来源需要重新定位。")}
          </p>
          <blockquote>{res.data?.quote}</blockquote>
          <Button
            onClick={() => act(() => read(res.data.work_id, res.data.asset_id))}
          >
            {tr("查看固定原件")}
          </Button>
        </Modal>
      )}
      {["columns", "filter"].includes(mod) && (
        <CatalogViewOptions
          close={() => M("")}
          saveSmart={() => chooseCmd("smart", "")}
          filter={filter}
          setFilter={(value) => {
            F(value);
            Off(0);
          }}
          recursive={recursive}
          setRecursive={(value) => {
            Recursive(value);
            Off(0);
          }}
          columns={columns}
          density={density}
          setDensity={(density) => layout({ density })}
          sort={sort}
          setSort={(value) => {
            Sort(value);
            columns.change({ descending: value === "year" });
            Off(0);
          }}
        />
      )}
      {mod === "filing" && filing && <Modal title={tr(filing.mode === "copy" ? "复制到…" : "移动到…")} close={() => M("")}>
        <Field name={tr("分类标准")}>
          <select aria-label={tr("分类标准")} value={filing.scheme} onChange={e => {Dest(""); setFiling({...filing, scheme:e.target.value});}}>
            {schemes.map(v => <option key={v.id} value={v.id} translate="no">{viewName(v)}</option>)}
          </select>
        </Field>
        <Field name={tr("目标目录")}>
          <select aria-label={tr("目标目录")} value={dest} onChange={e => Dest(e.target.value)} disabled={targetTree?.view !== filing.scheme}>
            <option value="">{tr("请选择")}</option>
            {targetTree?.view === filing.scheme && targetTree.nodes.map(n => <option key={n.id} value={n.id}>
              {pathTo(n.id, targetTree.nodes).map(folderName).join(" / ")}
            </option>)}
          </select>
        </Field>
        <ErrorLine text={targetError}/>
        <Button primary disabled={!dest || targetTree?.view !== filing.scheme}
          onClick={() => act(async () => { await fileItems(filing.items, dest, filing.mode); M(""); })}>
          {tr(filing.mode === "copy" ? "复制" : "移动")}
        </Button>
      </Modal>}
      {folderLinks&& <LibraryFolderDialog initialView={folderLinks.view} initialNode={folderLinks.node}
        navigate={r=>r.kind==="library-folder"?act(()=>revealFolder(r)):open(r)}
        onChanged={()=>{C(n=>n+1);Tick(n=>n+1)}} dismiss={()=>setFolderLinks(null)}/>}
      {deletingFolder && <Modal title={tr("删除目录")} close={() => setDeletingFolder(null)}>
        <p>{tr("删除「{name}」及其子目录？馆藏文献、PDF 和稿件中的引用均会保留。", {
          name: folderName(deletingFolder.folder),
        })}</p>
        <div className="dock-actions">
          <Button onClick={() => setDeletingFolder(null)}>{tr("取消")}</Button>
          <Button primary onClick={() => act(async () => {
            const {folder, subtree} = deletingFolder;
            const result = await batch([{op:"delete", node:folder.id, rev:folder.rev, subtree}], [],
              {library_id:ui.library, view:folder.view, node:folder.id});
            setDeletingFolder(null);
            Receipt({...result, notice:"已删除目录"});
          })}>{tr("删除目录")}</Button>
        </div>
      </Modal>}
      {mod === "directory" && (
        <Modal
          title={tr(op === "create_view" ? "新建分类标准" : "目录与成员")}
          close={() => M("")}
        >
          {op !== "create_view" && (
            <p>
              {tr(
                {
                  create: "新建下级目录",
                  create_view: "新建视图",
                  smart: "保存智能目录",
                  rename: "重命名当前目录",
                  reparent: "移动目录",
                  add: "加入已选文献",
                  remove: "从当前目录移出已选文献",
                  move: "移动已选文献",
                  pin: "固定成员",
                  lock: "锁定目录名称",
                }[op],
              )}{" "}
              ·{" "}
              {pathTo(
                cmdNode,
                ["remove", "move", "pin"].includes(op)
                  ? catalogTree?.nodes
                  : tree?.nodes,
              )
                .map(folderName)
                .join(" / ") || viewName(activeView)}
            </p>
          )}
          {["create", "smart", "rename", "create_view"].includes(op) && (
            <Field name={tr("名称")}>
              <input
                autoFocus
                aria-label={tr("名称")}
                maxLength={200}
                value={field}
                onChange={(e) => FieldValue(e.target.value)}
              />
            </Field>
          )}
          {["move", "add", "reparent"].includes(op) && (
            <Field name={tr("目标目录")}>
              <select value={dest} onChange={(e) => Dest(e.target.value)}>
                <option value="">
                  {op === "reparent"
                    ? tr("视图根目录")
                    : op === "add" && cmdNode
                      ? tr("当前目录")
                      : tr("请选择")}
                </option>
                {tree?.nodes
                  .filter(n => op !== "reparent" || !pathTo(n.id).some(p => p.id === cmdNode))
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {folderName(n)}
                    </option>
                  ))}
              </select>
            </Field>
          )}
          <small>
            {["add", "remove", "move", "pin"].includes(op) &&
              tr("{n} 篇已选", { n: sel.length })}
          </small>
          <Button
            primary
            disabled={
              (["create", "create_view", "rename", "smart"].includes(op) &&
                !field.trim()) ||
              (op === "move" && !dest) ||
              (op === "add" && !(dest || cmdNode))
            }
            onClick={() =>
              act(async () => {
                if (op === "add" || op === "move") {
                  await fileItems(
                    transferItems(sel),
                    dest || cmdNode,
                    op === "move" ? "move" : "copy",
                  );
                  M("");
                  return;
                }
                const items = ["remove", "pin"].includes(op)
                  ? sel.map((work) => ({
                      op,
                      node: cmdNode,
                      to: dest,
                      work,
                    }))
                  : [
                      {
                        op: op === "smart" ? "create" : op,
                        ref: "new",
                        title: field.trim(),
                        node: cmdNode || null,
                        parent:
                          op === "reparent" ? dest || null : cmdNode || null,
                        kind: op === "smart" ? "hybrid" : "manual",
                        query:
                          op === "smart"
                            ? { ...filter, ...(q ? { q } : {}) }
                            : {},
                      },
                    ];
                const members = ["remove", "pin"].includes(op);
                const result = await batch(items, members ? sel : undefined, {
                  ...criteria,
                  view: members ? view : browseView,
                  node:
                    op === "reparent" || op === "create_view"
                      ? null
                      : cmdNode || null,
                });
                if (result.created?.new) {
                  const scheme =
                    op === "create_view" ? result.created.new : browseView;
                  const folder = op === "create_view" ? "" : result.created.new;
                  if (op === "create_view") {
                    browseScheme(scheme);
                    return;
                  }
                  const fresh = await endpoint(
                    "views?view=" + encodeURIComponent(scheme),
                  );
                  changeView(scheme, folder, !!reader);
                  setTreeResult({ view: scheme, data: fresh });
                  const parents = pathTo(folder, fresh.nodes).slice(0, -1);
                  const expand = {
                    ...getView(scheme).expanded,
                    ...Object.fromEntries(parents.map((p) => [p.id, true])),
                  };
                  Expand(expand);
                  saveView(scheme, {
                    expanded: expand,
                    node: folder,
                    path: pathTo(folder, fresh.nodes).map((p) => p.id),
                  });
                }
              })
            }
          >
            {tr(
              ["create", "create_view", "smart"].includes(op)
                ? "创建"
                : "提交变更",
            )}
          </Button>
        </Modal>
      )}
      {schemeToDelete && <Modal title={tr("删除分类标准")} close={() => setSchemeToDelete(null)}>
        <p>{tr("删除「{name}」及其目录和归类关系？文献仍保留在馆藏中。", {name:viewName(schemeToDelete)})}</p>
        <div className="dock-actions">
          <Button onClick={() => setSchemeToDelete(null)}>{tr("取消")}</Button>
          <Button primary onClick={() => act(async () => {
            const {id, rev} = schemeToDelete;
            await batch([{op:"delete_view", view:id, rev}], [], {...criteria, view:id, node:null});
            setSchemeToDelete(null);
          })}>{tr("删除")}</Button>
        </div>
      </Modal>}
      {strip.popup}
      {importing > 0 && <div className="desk-receipt" role="status">{tr("正在导入…")}</div>}
      {receipt && !importing && (
        <div className="desk-receipt" role="status">
          <Check size={14} />{" "}
          {receipt.notice
            ? tr(receipt.notice, { n: receipt.n })
            : receipt.conflicts?.length
              ? tr("部分字段已有更新，请核对")
              : receipt.undone
                ? tr("已撤销变更")
                : tr("已提交 {n} 项变更", { n: receipt.applied || 0 })}
          {receipt.errors?.length > 0 && <div role="alert" className="import-errors">{receipt.errors.join("\n")}</div>}
          {receipt.batch_id && !receipt.undone && (
            <button
              onClick={() =>
                act(async () => {
                  const reverted = await endpoint(
                    "batches/" + receipt.batch_id + "/undo",
                    "POST",
                  );
                  Receipt(reverted);
                  change();
                })
              }
            >
              {tr("撤销本次整理")}
            </button>
          )}
          <button aria-label={tr("关闭")} onClick={() => Receipt(null)}>
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
function downloadText(job: Row) {
  if (job.status === "queued")
    return job.message
      ? tr("等待重试 · ") + tr(job.message)
      : tr("原文下载已排队");
  if (job.status === "running") return tr("正在查找并下载原文…");
  return tr(
    job.message ||
      (
        {
          ready: "原件可读",
          downloaded: "原文已下载",
          cancelled: "下载已取消",
          failed: "下载失败",
        } as Row
      )[job.status] ||
      "",
  );
}
export function Acquire({ work, initialVersion = "", act, done, close }: any) {
  const [v, V] = useState<string>(initialVersion),
    [rev, R] = useState(0);
  const [w, error] = useLoad(
    () => endpoint("works/" + work + "?version=" + encodeURIComponent(v)),
    [work, v, rev],
  );
  const missing = w?.versions.filter(
    (version) =>
      !w.resolution.choices.some((a) => a.version === version.id && a.readable),
  );
  const selected = v || missing?.at(-1)?.id || w?.selected_version;
  useEffect(() => {
    if (!v && selected) V(selected);
  }, [v, selected]);
  const current = w?.selected_version === selected ? w : null;
  const files =
    current?.resolution.choices.filter((a) => a.version === selected) || [];
  const readable = files.filter((a) => a.readable);
  const job = current?.download;
  const pending = ["queued", "running"].includes(job?.status);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => R((n) => n + 1), 1200);
    return () => clearTimeout(timer);
  }, [pending, w]);
  return (
    <Modal title={tr("原文与附件")} close={close}>
      <ErrorLine text={error} />
      {w && (
        <>
          <p>{w.title}</p>
          <Field name={tr("目标版本")}>
            <select value={selected} onChange={(e) => V(e.target.value)}>
              {w.versions.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </select>
          </Field>
          {files.length > 0 && (
            <ul className="original-file-list">
              {files.map((file) => (
                <li key={file.id}>
                  <FileText size={16} aria-hidden="true" />
                  <span>{file.filename}</span>
                  {file.readable ? (
                    <Button onClick={() => done(file.id)}>
                      {tr("打开原文")}
                    </Button>
                  ) : (
                    <small>{tr("原件缺失")}</small>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!readable.length && (
            <Button
              primary
              disabled={pending || !current}
              onClick={() =>
                act(async () => {
                  await api("assets/download", "POST", {
                    work_id: work,
                    version_id: selected,
                  });
                  R((n) => n + 1);
                })
              }
            >
              {job && !pending
                ? tr("重新查找公开原文")
                : tr("查找并下载公开原文")}
            </Button>
          )}
          {job && <p role="status">{downloadText(job)}</p>}
          <Field name={tr("附加本地文件")}>
            <input
              type="file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f)
                  act(async () => {
                    const { asBase64 } = await import("./shared");
                    const res = await api("imports", "POST", {
                      work_id: work,
                      name: f.name,
                      base64: await asBase64(f),
                      record: {
                        title: w.title,
                        version: w.versions.find((x) => x.id === selected)
                          ?.label,
                      },
                    });
                    done(res.items[0]?.asset?.id);
                  });
              }}
            />
          </Field>
          {(w.data.open_url || w.data.url || w.data.ids?.doi) && (
            <a
              href={
                w.data.open_url ||
                w.data.url ||
                "https://doi.org/" + w.data.ids.doi
              }
              target="_blank"
              rel="noreferrer"
            >
              {tr("访问出版商或开放来源 ↗")}
            </a>
          )}
        </>
      )}
    </Modal>
  );
}
