import { warmResearchReader, workspaceArrival } from "./workspaceArrival";
import { onDemand } from "./onDemand";
import { showWorkspace } from "./PaneHandoff";
import { FileShare } from "./FileShare";
import {
  applyLanguage,
  currentLanguage,
  Language,
  t,
} from "./locale";
import {ActionHint} from "./ActionHint";
import React, { useRef, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BookMarked,
  BookOpen,
  BookOpenText,
  Cpu,
  Check,
  CheckCircle2,
  ChevronRight,
  FilePenLine,
  FileStack,
  FileText,
  FlaskConical,
  Folder,
  FolderOpen,
  Compass,
  Layers,
  Languages,
  LibraryBig,
  Link2,
  MessageSquare,
  Network,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Plus,
  Search,
  Settings2,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  auth,
  Button,
  Busy,
  Chip,
  Empty,
  ErrorLine,
  Field,
  L,
  Modal,
  Row,
  Rows,
  stamp,
  Tabs,
  Title,
  types,
  useLoad,
  taskProject, taskView,
} from "./shared";
import { Graph } from "./Graph";
import { Comparison, Equation, Outcome } from "./ResearchTools";
import { Author, Collection, Recommendations } from "./Knowledge";
import { ResearchDesk } from "./ResearchDesk";
const ExplorationDesk = onDemand(() => import("./ExplorationDesk"));
const QuickCapture = React.lazy(() => import("./ExplorationCommon").then(m=>({default:m.QuickCapture})));
const WritingDesk = onDemand(() => import("./WritingDesk"));
import ResearchAccessWindow from "./ResearchAccessWindow";
import { Assistant } from "./Assistant";
import { AppearanceProvider, ThemeSwitch, NavigationIcon } from "./appearance";
import { CreateForm, LinkForm } from "./Forms";
import { Library, Discover } from "./Library";
const Editor = onDemand(() =>
  import("./Editor").then((m) => ({ default: m.Editor })),
);
import { FirstUse, GlobalSearch } from "./SharedPages";
import { ModelConnections } from "./ModelConnections";
import { Settings } from "./Settings";
import { Jobs } from "./JobActivity";
import "./style.css";
import "./workbench.css";
import "./ai-permissions.css";
import "./tree-hierarchy.css";
import "./settings.css";
import { AiPermissions } from "./AiPermissions";
import { BottomPanel } from "./BottomPanel";
import {
  AssistantToggle,
  DetailsToggle,
  AssistantDivider,
  WorkbenchContext,
  useWorkbench,
  useDesk,
  ResourceCollection,
  ContextMenu,
} from "./workspaceUI";
const nav = [
  ["literature", "文献", LibraryBig],
  ["research", "研究", FlaskConical],
  ["writing", "写作", FilePenLine],
  ["learning", "探索", Compass],
] as const;
const tools = [
  ["jobs", "后台任务", Layers],
  ["models", "模型与连接", Cpu],
  ["settings", "设置", Settings2],
] as const;
const pageNames = new Set<string>([...nav, ...tools].map(([name]) => name));
function addressPage() {
  const hash = location.hash.slice(1);
  if (hash === "today") {
    history.replaceState(history.state, "", "#literature");
    return "literature";
  }
  return hash === "exploration" ? "learning" : hash;
}
const LiteratureDesk = onDemand(() =>
  import("./LiteratureDesk").then((x) => ({ default: x.LiteratureDesk })),
);
function AreaList({ workspace, open, create, rev }: any) {
  const k = types[workspace];
  const [items, error] = useLoad(
    () => api("objects?kind=" + k),
    [workspace, rev],
    [],
  );
  const icon = nav.find((x) => x[0] === workspace)?.[2] || Folder;
  const Icon = icon;
  const kindLabel = { project: "课题", manuscript: "稿件", course: "课程" }[k];
  const names = {
    research: ["研究课题", "记录问题、推导、证据与进展"],
    writing: ["写作空间", "独立稿件、引用与编译记录"],
    learning: ["课程与专题", "整理学习单元、个人理解和练习证据"],
  }[workspace];
  return (
    <>
      <Title
        title={t(names[0])}
        sub={names[1]}
        action={
          <Button primary onClick={() => create(k)}>
            <Plus size={16} />
            {t("新建" + kindLabel)}
          </Button>
        }
      />
      <ErrorLine text={error} />
      {items.length ? (
        <ResourceCollection
          scope={"module-list:" + workspace}
          rows={items}
          open={open}
          className="area-objects"
          render={(o) => (
            <>
              <Icon size={19} />
              <div>
                <h2>{o.title}</h2>
                <p>{o.data.goal || o.data.body || o.data.entry || L(k)}</p>
              </div>
              <small>{stamp(o.updated)}</small>
            </>
          )}
        />
      ) : (
        <section className="card">
          <Empty
            icon={Icon}
            title={t("尚无" + kindLabel)}
            action={
              <Button onClick={() => create(k)}>
                <Plus size={14} />
                {t("创建第一份" + kindLabel)}
              </Button>
            }
          >
            {t(names[1])}
          </Empty>
        </section>
      )}
    </>
  );
}
function RecordDetail({ obj, root, refresh, act, create, open }: any) {
  const [edit, E] = useState(false),
    [title, N] = useState(""),
    [body, B] = useState(""),
    [attrs, D] = useState("{}"),
    [error, F] = useState(""),
    [tab, T] = useState("record"),
    [merge, M] = useState<any>(null);
  const area =
    obj.kind === "project"
      ? "research"
      : obj.kind === "course"
        ? "learning"
        : null;
  const [children] = useLoad(
    () => api("objects?scope=" + obj.id),
    [obj.id, obj.edges?.length, obj.rev],
    [],
  );
  useEffect(() => {
    T("record");
    E(false);
  }, [obj.id]);
  const attributes = Object.entries(obj.data).filter(
    ([key]) => !["body", "goal", "ai_scope", "quote", "reason"].includes(key),
  );
  return (
    <>
      {area && (
        <Tabs
          value={tab}
          onChange={T}
          items={[
            ["record", "概览"],
            ["items", area === "research" ? "问题与记录" : "单元与学习记录"],
            ["find", "问题检索"],
            ...(area === "research" ? [["mine", "我的成果"]] : []),
          ]}
        />
      )}
      {tab === "find" ? (
        <>
          <Discover scope={obj.id} act={act} refresh={refresh} open={open} />
          <Recommendations
            scope={obj.id}
            rev={obj.rev}
            act={act}
            refresh={refresh}
            open={open}
          />
        </>
      ) : tab === "items" || tab === "mine" ? (
        <section className="card padded">
          <div className="section-head">
            <h2>{tab === "mine" ? t("已记录的贡献与结果") : t("当前记录")}</h2>
            <Button
              onClick={() =>
                create(
                  area === "research" ? "researchRecord" : "learningRecord",
                )
              }
            >
              <Plus size={14} />
              {t("添加记录")}
            </Button>
          </div>
          <Rows
            scope={"children:" + obj.id}
            rows={children.filter(
              (x) =>
                tab !== "mine" ||
                ["contribution", "result"].includes(x.kind) ||
                (x.kind === "work" && x.data.confirmed_authorship),
            )}
            open={open}
          />
        </section>
      ) : (
        <section className="card padded">
          <div className="section-head">
            <h2>{area ? t("目标与进展") : L(obj.kind)}</h2>
            <Button
              onClick={() => {
                N(obj.title);
                B(obj.data.body || obj.data.goal || "");
                D(
                  JSON.stringify(
                    Object.fromEntries(
                      Object.entries(obj.data).filter(
                        ([k]) => !["goal", "body", "ai_scope"].includes(k),
                      ),
                    ),
                    null,
                    2,
                  ),
                );
                E(true);
              }}
            >
              {t("编辑记录")}
            </Button>
          </div>
          <div className="prose">
            {obj.data.body ||
              obj.data.goal ||
              obj.data.quote ||
              obj.data.reason ||
              t("暂无正文。")}
          </div>
          {attributes.length > 0 && (
            <details className="record-metadata">
              <summary>{t("结构化属性")}</summary>
              {attributes.map(([k, v]) => (
                <div className="attribute" key={k}>
                  <small>{L(k)}</small>
                  <span>{typeof v === "string" ? v : JSON.stringify(v)}</span>
                </div>
              ))}
            </details>
          )}
          {obj.kind === "suggestion" && obj.data.type === "duplicate" && (
            <Button
              onClick={() =>
                act(async () => {
                  const a = await api("objects/" + obj.data.left),
                    b = await api("objects/" + obj.data.right);
                  const p = {
                    source: b.id,
                    target: a.id,
                    revisions: [b.rev, a.rev],
                  };
                  M({ p, view: await api("works/merge", "POST", p) });
                })
              }
            >
              {t("比较并合并作品")}
            </Button>
          )}
          {area && (
            <Button
              onClick={() =>
                create(
                  area === "research" ? "researchRecord" : "learningRecord",
                )
              }
            >
              <Plus size={14} />
              {t("添加")}
              {area === "research" ? t("研究") : t("学习")}
              {t("记录")}
            </Button>
          )}
        </section>
      )}
      {edit && (
        <Modal title={t("编辑记录")} close={() => E(false)}>
          <Field name={t("名称")}>
            <input value={title} onChange={(e) => N(e.target.value)} />
          </Field>
          <Field name={t("内容")}>
            <textarea value={body} onChange={(e) => B(e.target.value)} />
          </Field>
          <details>
            <summary>{t("结构化属性")}</summary>
            <textarea
              rows={6}
              value={attrs}
              onChange={(e) => D(e.target.value)}
            />
          </details>
          <ErrorLine text={error} />
          <Button
            primary
            onClick={async () => {
              try {
                await api("objects/" + obj.id, "PATCH", {
                  rev: obj.rev,
                  title,
                  data: {
                    ...JSON.parse(attrs),
                    body,
                    ...(area ? { goal: body } : {}),
                  },
                });
                E(false);
                refresh();
              } catch (e) {
                F(e.message);
              }
            }}
          >
            {t("保存修订")}
          </Button>
        </Modal>
      )}
      {merge && (
        <Modal title={t("合并预览")} close={() => M(null)}>
          <pre>{JSON.stringify(merge.view, null, 2)}</pre>
          <Button
            primary
            onClick={() =>
              act(async () => {
                await api("works/merge", "POST", {
                  ...merge.p,
                  preview: false,
                });
                await api("objects/" + obj.id, "PATCH", {
                  rev: obj.rev,
                  data: { status: "accepted" },
                });
                M(null);
                refresh();
              })
            }
          >
            {t("确认合并")}
          </Button>
        </Modal>
      )}
    </>
  );
}
const chatTextSizeKey = "atlas-chat-text-size";
function readChatTextSize() {
  const value = localStorage.getItem(chatTextSizeKey);
  return value === "small" || value === "large" ? value : "standard";
}

function workspaceAssistant(page: string, state?: Row) {
  if (page === "learning") return state?.assistant ?? false;
  // Older writing tools also saved "closed" when opening any inspector.
  if (page === "writing" && !state?.writingDock) return true;
  return state?.assistant ?? window.innerWidth > 710;
}

// Keep pointer and keyboard feedback independent of saving the current editor,
// restoring the destination and the compositor's temporary workspace snapshot.
function WorkspaceNavigation({ app, page, visible, mobile, navigate, prepareReader }: {
  app: Row; page: string; visible: boolean; mobile: boolean;
  navigate: (page: string, switching: boolean) => Promise<unknown>;
  prepareReader: (start?: boolean) => void;
}) {
  const [pending, setPending] = useState("");
  const sequence = useRef(0);
  const warmResearch = () => warmResearchReader(app.library_id);
  async function choose(next: string) {
    if (pending === next) return;
    const ticket = ++sequence.current;
    setPending(next);
    try {
      await navigate(next, !!pending);
    } finally {
      if (ticket === sequence.current) setPending("");
    }
  }
  return (
    <aside
      id="workspace-navigation"
      className={
        "sidebar " + (mobile && visible ? "mobile-open" : "")
      }
      hidden={!visible}
    >
      <div className="brand">
        <ThemeSwitch library={app.library_id} />
        <div>Research Atlas</div>
      </div>
      <div className="nav-label">{t("工作区")}</div>
      <nav aria-label={t("工作区")}>
        {nav.map(([k, title, Icon]) => (
          <button
            key={k}
            type="button"
            title={t(title)}
            aria-label={t(title)}
            aria-current={(pending || page) === k ? "page" : undefined}
            onPointerEnter={k === "literature" ? () => prepareReader() : k === "research" ? warmResearch : undefined}
            onFocus={k === "literature" ? () => prepareReader() : k === "research" ? warmResearch : undefined}
            onPointerDown={k === "literature" ? e => {
              if (e.button === 0 && e.isPrimary) prepareReader(true);
            } : undefined}
            onClick={() => choose(k)}
          >
            <NavigationIcon name={k} fallback={Icon} size={18} />
          </button>
        ))}
      </nav>
      <div className="nav-label second">{t("共享工具")}</div>
      <nav aria-label={t("共享工具")}>
        {tools.map(([k, title, Icon]) => (
          <button
            key={k}
            type="button"
            title={t(title)}
            aria-label={t(title)}
            aria-current={(pending || page) === k ? "page" : undefined}
            onClick={() => choose(k)}
          >
            <NavigationIcon name={k} fallback={Icon} size={17} />
          </button>
        ))}
      </nav>
      <div className="sidebar-foot">
        <span className="status-dot" />
        <span>{app.sample ? t("独立演示库") : t("本地工作台")}</span>
      </div>
    </aside>
  );
}

function App() {
  const mainRef = React.useRef<HTMLElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const navigation = useRef(0);
  const assistantWrites = useRef(Promise.resolve());
  const literatureBridge = useRef<any>(null);
  const resumePdf = useRef<{asset:string; page:number; size?:number} | null>(null);
  function prepareReader(start = false) {
    // Hover only warms a decoder. On activation overlap the last focused
    // immutable PDF with the outgoing editor save. Always re-read the layout.
    const resume = resumePdf.current;
    if (!resume || literatureBridge.current || document.hidden) return;
    if (start) {
      void import("./ArticleReader").then(m => m.prepareLibraryPdf(resume.asset, resume.page, resume.size)).catch(() => {});
      return;
    }
    void import("./pdfDocument").then(m => m.primePdfDecoder()).catch(() => {});
  }
  const arrival = useRef<typeof api | ReturnType<typeof workspaceArrival>>(api);
  const openingReader = useRef<Row | null>(null);
  const [explorationContext, setExplorationContext] = useState<Row>({});
  const [permissionSlot, setPermissionSlot] = useState<HTMLDivElement | null>(null);
  const [headerHost, setHeaderHost] = useState<HTMLDivElement | null>(null);
  const [searchActions, setSearchActions] = useState<HTMLDivElement | null>(
    null,
  );
  const languageRevision = useRef(0);
  const [app, A] = useState<Row | null>(null),
    [rev, U] = useState(0),
    [page, P] = useState("literature"),
    [root, R] = useState<Row | null>(null),
    [obj, O] = useState<Row | null>(null),
    [editorFile, setEditorFile] = useState<{owner: string; name?: string; selection?: string; paper?: string; asset?: string; section?: number; writing?: {start:number;end:number}} | null>(null),
    [focus, F] = useState<any>(null),
    [modal, M] = useState(""),
    [kind, K] = useState(""),
    [assistantOpen, S] = useState(true),
    [compactWindow, setCompactWindow] = useState(() => matchMedia("(max-width: 900px)").matches),
    [assistantDrawer, setAssistantDrawer] = useState(false),
    [selection, Q] = useState<any>({}),
    [toast, Y] = useState(""),
    [fatal, Z] = useState(""),
    [navOpen, N] = useState(false),
    [mobileNav, setMobileNav] = useState(
      () => matchMedia("(max-width: 700px)").matches,
    ),
    [pendingLanguage, setPendingLanguage] = useState<Language | null>(null),
    [chatTextSize, setChatTextSize] = useState<string>(readChatTextSize);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === chatTextSizeKey || event.key === null)
        setChatTextSize(readChatTextSize());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const ui = useWorkbench(app?.library_id || "", page, clip => {
    Q(clip);
    revealAssistant();
  });
  const assistantOverlay = (page === "writing" || page === "research" || page === "learning") && compactWindow;
  const literatureDesk = page === "literature" && (!obj || obj.kind === "work");
  const projectFocus = !literatureDesk && !!types[page] && ui.focusPanels != null;
  const focused = (literatureDesk || projectFocus) && ui.focusPanels != null;
  const assistant = projectFocus ? !!ui.focusPanels?.assistant : assistantOverlay ? assistantDrawer : assistantOpen;
  function toggleFocus() {
    if (literatureDesk) literatureBridge.current?.focusMode(!focused);
    else ui.setFocusPanels(focused ? null : {});
  }
  useEffect(() => {
    if (!types[page] || literatureDesk) return;
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || ui.menu ||
          (event.target instanceof Element && event.target.closest('[role="dialog"],dialog')) ||
          document.querySelector('[aria-modal="true"]:not([hidden])')) return;
      const shortcut = event.altKey && event.code === "KeyF" && !event.metaKey && !event.ctrlKey;
      if (!shortcut && !(event.key === "Escape" && projectFocus)) return;
      if (event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable=true], .rs-terminal, select")) return;
      event.preventDefault();
      ui.setFocusPanels(projectFocus ? null : {});
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [page, literatureDesk, projectFocus, ui.menu, ui.setFocusPanels]);
  React.useLayoutEffect(() => { mainRef.current?.scrollTo(0, 0); }, [page]);
  useEffect(() => {
    const size = matchMedia("(max-width: 900px)");
    const changed = () => {
      setCompactWindow(size.matches);
      setAssistantDrawer(false);
    };
    size.addEventListener("change", changed);
    return () => size.removeEventListener("change", changed);
  }, []);
  useEffect(() => {
    const size = matchMedia("(max-width: 700px)");
    const changed = () => setMobileNav(size.matches);
    size.addEventListener("change", changed);
    return () => size.removeEventListener("change", changed);
  }, []);
  React.useLayoutEffect(() => {
    document.documentElement.style.setProperty(
      "--ui-scale",
      String(ui.settings.scale / 100),
    );
  }, [ui.settings.scale]);
  const refresh = () => U((x) => x + 1);
  const act = async (fn: any) => {
    try {
      return await fn();
    } catch (e) {
      Y(e.message || String(e));
    }
  };
  useEffect(() => {
    let valid = true;
    const observedLanguage = languageRevision.current;
    api("bootstrap")
      .then(async (b) => {
        if (!valid) return;
        auth(b.token);
        if (observedLanguage === languageRevision.current)
          applyLanguage(b.preferences.language);
        else b.preferences.language = currentLanguage();
        if (rev === 0) {
          const page =
            addressPage() ||
            localStorage.getItem("atlas-page") ||
            "literature";
          await go(
            pageNames.has(page) ? page : "literature",
            b.workspaces,
            "atlas-workbench:" + b.library_id,
            true,
          );
          if (!valid) return;
          if (!taskView && !b.sample && !b.preferences.onboarded) M("setup");
        }
        A(b);
      })
      .catch((e) => valid && Z(e.message));
    return () => {
      valid = false;
    };
  }, [rev]);
  useEffect(() => {
    if (!app) return;
    const followAddress = () => {
      const next = addressPage() || "literature";
      if (pageNames.has(next)) void act(() => go(next));
    };
    window.addEventListener("hashchange", followAddress);
    const current = addressPage();
    if (pageNames.has(current) && current !== page) followAddress();
    return () => window.removeEventListener("hashchange", followAddress);
  }, [app, ui.key]);
  // go() and open() have just loaded this exact object, including its edges.
  // Changing IDs still cancels the previous load. Only a new revision needs a refetch.
  const seenRevision = useRef(0);
  useEffect(() => {
    const changed = seenRevision.current !== rev;
    seenRevision.current = rev;
    if (!obj || !changed) return;
    let valid = true;
    api("objects/" + obj.id)
      .then((item) => {
        if (valid) {
          O(item);
          if (root?.id === obj.id) R(item);
        }
      })
      .catch((e) => valid && Y(e.message));
    return () => {
      valid = false;
    };
  }, [rev, obj?.id]);
  useEffect(() => {
    const capture = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        e.stopPropagation();
        M("explore-capture");
      }
    };
    const cb = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        M((m) => (m === "search" ? "" : "search"));
      }
    };
    // Handle quick capture even while a nested code editor owns the keyboard.
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", cb);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", cb);
    };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => Y(""), 6000);
    return () => clearTimeout(t);
  }, [toast]);
  async function guard() {
    const flush = (window as any).__atlasSave;
    if (flush) await flush();
  }
  function displayPage(next: string, initial = false) {
    const address = location.hash.slice(1);
    if (address !== next) {
      if (!initial) history.pushState(history.state, "", "#" + next);
      else if (!pageNames.has(address)) history.replaceState(history.state, "", "#" + next);
    }
    P(next);
    localStorage.setItem("atlas-page", next);
  }
  async function go(next: string, state?: Row, libraryKey = ui.key, initial = false) {
    const epoch = ++navigation.current;
    if (next === "learning") ExplorationDesk.preload();
    if (next === "research") warmResearchReader(app?.library_id);
    if (next === "literature") {
      LiteratureDesk.preload();
      prepareReader(true);
    }
    if (next === "writing") WritingDesk.preload();
    await guard();
    if (epoch !== navigation.current) return;
    await assistantWrites.current;
    if (epoch !== navigation.current) return;
    const fresh = types[next] && (!state || state[next]?.root || state[next]?.object);
    const [destination, readerState] = await Promise.all([
      initial && taskView && next !== "literature"
        ? taskProject
          ? api("objects/" + encodeURIComponent(taskProject)).then((o) =>
              ({ state: {root: o.id, object: o.id}, root: o, object: o }))
          : {state: {}, root: null, object: null}
        : fresh ? api("workspaces/" + next) : null,
      next === "literature" ? api("literature/reader").catch(() => null) : null,
    ]);
    if (epoch !== navigation.current) return;
    const st = types[next] ? destination?.state ?? state?.[next] ?? {} : null;
    const r = destination?.root ?? null;
    const object = st?.object && st.object === st.root ? r : destination?.object ?? null;
    const incoming = initial || page !== next ? workspaceArrival(next, object, readerState, app?.library_id) : null;
    if (literatureBridge.current) resumePdf.current = literatureBridge.current.readingPdf();
    await showWorkspace(initial ? null : shell.current, next, () => {
      if (epoch !== navigation.current) return false;
      arrival.current = incoming ?? api;
      openingReader.current = readerState;
      if (initial || next !== page) ui.setFocusPanels(readerState?.layout.focus ? {} : null);
      displayPage(next, initial);
      N(false);
      R(r);
      O(next === "literature" && object?.kind === "work" ? null : object);
      Q({});
      F(null);
      M((active) => active === "explore-capture" ? active : "");
      if (object && (next !== "literature" || object.kind !== "work"))
        ui.restoreDocument(object, next, libraryKey);
      setAssistantDrawer(false);
      if (st) S(!taskView && workspaceAssistant(next, st));
      return true;
    }, incoming?.opening);
  }
  async function open(item: Row, at?: any, move = false) {
    if(item.kind==="exploration-note"){
      const note = await api("exploration/links/"+item.id);
      return open({id:note.project,kind:"course"},{explore:note.id,anchor:at?.anchor,time:Date.now()});
    }
    if (item.kind === "library-entry") {
      const request = navigation.current + 1;
      await go("literature");
      if (navigation.current === request) F({entryTarget:item});
      return;
    }
    if (item.kind === "library-folder") {
      const request = navigation.current + 1;
      await go("literature");
      if (navigation.current === request) F({folderTarget:item});
      return;
    }
    const epoch = ++navigation.current;
    await guard();
    if (epoch !== navigation.current) return;
    if (item.kind === "anchor") {
      const a = await api("anchors/" + item.id + "/resolve");
      if (epoch !== navigation.current) return;
      return open({ id: a.data.work_id, kind: "work" }, a.data, move);
    }
    const o = await api("objects/" + item.id);
    if (epoch !== navigation.current) return;
    let next = page;
    const direct = Object.keys(types).find((k) => types[k] === o.kind);
    if (
      !types[next] ||
      move ||
      (["project", "course", "manuscript"].includes(o.kind) && direct)
    )
      next =
        direct ||
        {
          unit: "learning",
          outcome: "learning",
          exercise: "learning",
          understanding: "learning",
          learning_evidence: "learning",
          result: "research",
          question: "research",
          task: "research",
        }[o.kind] ||
        "literature";
    if (o.kind === "work") next = "literature";
    if (next !== page && types[next] && next !== "literature") {
      await assistantWrites.current;
      const st = (await api("workspaces"))[next];
      if (epoch !== navigation.current) return;
      setAssistantDrawer(false);
      S(workspaceAssistant(next, st));
    }
    if (next !== "literature" || o.kind !== "work") ui.documentTarget(o, next);
    let r = next === page ? root : null;
    if (o.kind === types[next]) r = next === "literature" ? null : o;
    arrival.current = api;
    if (next !== page) ui.setFocusPanels(null);
    displayPage(next);
    R(r);
    O(o);
    // Two deliberate opens of the same work are distinct, even without a page.
    // Data refreshes keep the previous request identity.
    F(o.kind === "work" ? { ...at } : at || null);
    Q({});
    M((active) => active === "explore-capture" ? active : "");
    await api("workspaces/" + next, "PATCH", {
      root: r?.id || null,
      object: o.id,
    });
  }
  async function back() {
    const epoch = ++navigation.current;
    await guard();
    if (epoch !== navigation.current) return;
    if (root && obj?.id !== root.id) {
      await open(root);
      return;
    }
    O(null);
    R(null);
    Q({});
    F(null);
    ui.target([]);
    await api("workspaces/" + page, "PATCH", { root: null, object: null });
  }
  function create(k) {
    K(k);
    M("create");
  }
  function revealAssistant() {
    if (projectFocus) return ui.revealPanel("assistant", true);
    if (assistantOverlay) setAssistantDrawer(true);
    else S(true);
  }
  function ask(text, anchors) {
    Q({ text, anchors });
    revealAssistant();
  }
  const openSafe = (o: Row, at?: any) => act(() => open(o, at));
  const work = !!types[page];
  const topVisible = !focused;
  const navVisible = !focused && (!mobileNav || navOpen);
  function showAssistant(open: boolean) {
    if (projectFocus) return ui.revealPanel("assistant", open);
    if (assistantOverlay) {
      setAssistantDrawer(open);
      return;
    }
    S(open);
    const save = assistantWrites.current.then(() =>
      api("workspaces/" + page, "PATCH", {
        assistant: open,
        ...(page === "writing" && { writingDock: true }),
      }),
    );
    assistantWrites.current = save.then(
      () => {},
      () => {},
    );
    act(() => save);
  }
  const navName =
    nav.find((x) => x[0] === page)?.[1] ||
    tools.find((x) => x[0] === page)?.[1];
  async function chooseLanguage(language: Language) {
    setPendingLanguage(language);
    try {
      const prefs = await api("settings", "PATCH", { language });
      languageRevision.current++;
      applyLanguage(prefs.language);
      A((previous) => ({
        ...previous,
        preferences: { ...previous.preferences, language: prefs.language },
      }));
    } catch (e) {
      Y(e.message);
    } finally {
      setPendingLanguage(null);
    }
  }
  const languageSelect = (
    <select
      aria-label={t("界面语言")}
      value={pendingLanguage ?? currentLanguage()}
      disabled={pendingLanguage !== null}
      onChange={(e) => chooseLanguage(e.target.value as Language)}
    >
      <option lang="en" value="en">
        English
      </option>
      <option lang="zh-CN" value="zh">
        中文
      </option>
    </select>
  );
  if (!app)
    return <div className="boot">{fatal || t("正在打开 Research Atlas…")}</div>;
  const researchDesk = page === "research" && (!obj || obj.kind === "project");
  const writingDesk = page === "writing" && (!obj || obj.kind === "manuscript");
  const exploring = page==="learning" && (!obj || obj.kind==="course");
  const permissions = {
    slot: permissionSlot, workspace: page, root, counts: app.counts, refresh,
    scale: ui.settings.scale / 100,
  };
  const focusLabel = t(focused ? "退出专注模式" : "专注模式");
  const focusButton = (
    <button type="button" className="workspace-focus panel-switch"
      title={focusLabel + " (⌥ F)"} aria-keyshortcuts="Alt+F"
      aria-label={focusLabel} aria-pressed={focused} onClick={toggleFocus}>
      {focused ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      <span>{focusLabel}</span>
    </button>
  );
  const focusActions = focused ? <>
    {!literatureDesk && <AssistantToggle controls="module-assistant" expanded={assistant}
      onClick={() => showAssistant(!assistant)} />}
    {focusButton}
  </> : null;
  const workbench = (
    <WorkbenchContext.Provider value={{ ...ui, focusActions }}>
      <div
        ref={shell}
        style={
          {
            "--ui-scale": ui.settings.scale / 100,
            "--module-ai-width": ((page === "writing" ? ui.settings.writingAiWidth : ui.settings.aiWidth) || 352) + "px",
            "--editor-size": (ui.settings.editorSize || 14) + "px",
          } as React.CSSProperties
        }
        data-chat-text-size={chatTextSize}
        data-desktop={navigator.userAgent.includes("AtlasDesktop/") || undefined}
        data-top-hidden={!topVisible}
        data-navigation-hidden={!navVisible}
        data-focus-mode={focused}
        data-focus-files={!!ui.focusPanels?.directory}
        data-focus-bottom={!!ui.focusPanels?.details}
        className={
          "shell " +
          (literatureDesk
            ? "literature-shell"
            : assistant && work
              ? "has-assistant"
              : "")
        }
      >
        <ActionHint />
        {focused && <div className="focus-fallback">{focusActions}</div>}
        <WorkspaceNavigation app={app} page={page} visible={navVisible} mobile={mobileNav}
          prepareReader={prepareReader}
          navigate={(k, switching) => {
            if (!switching && k === "literature" && literatureDesk && literatureBridge.current) {
              literatureBridge.current.showDirectory();
              if (mobileNav) N(false);
              return Promise.resolve();
            }
            return act(() => go(k));
          }} />
        <header id="workspace-topbar" className="topbar" hidden={!topVisible}>
          {mobileNav && <button type="button" className="panel-switch workspace-menu"
            aria-controls="workspace-navigation" aria-expanded={navVisible}
            aria-label={t(navVisible ? "收起工作区导航" : "展开工作区导航")}
            onClick={() => N(!navVisible)}><PanelsTopLeft size={16} /></button>}
          <div className="crumb">
            <strong>{t(navName)}</strong>
            {root && !(root.id===obj?.id && (page==="research"||page==="writing"||exploring)) && (
              <>
                <ChevronRight size={13} />
                <span>{root.title}</span>
              </>
            )}
          </div>
          <div className="module-tools" ref={setHeaderHost} />
          <span className="spacer" />
          <div className="workspace-search-actions" ref={setSearchActions}>
            {work && topVisible && focusButton}
            <button
              className="global"
              aria-label={t("全局搜索")}
              onClick={() => M("search")}
            >
              <Search size={15} />
              <span>{t("全局搜索")}</span>
              <kbd>⌘ K</kbd>
            </button>
            {!literatureDesk && work && (
              <AssistantToggle
                controls="module-assistant"
                expanded={assistant}
                onClick={() => showAssistant(!assistant)}
              />
            )}
          </div>
          {work && <div className="ai-permission-slot" ref={setPermissionSlot} />}
        </header>
        {work && !literatureDesk && !researchDesk && !writingDesk && !exploring && (
          <AiPermissions key={page + (root?.id || "")} {...permissions} />
        )}
        <main ref={mainRef} data-page={page} data-atlas-project={page === "literature" ? "" : root?.id || ""}>
          <div hidden={page !== "models"} className={page === "models" ? "main-inner" : undefined}>
            <ModelConnections key={app.library_id} visible={page === "models"} />
          </div>
          {page !== "models" && <React.Suspense key={page} fallback={<Busy />}>
            <div className="main-inner">
              {literatureDesk ? (
                <LiteratureDesk
                  libraryName={app.preferences.library_name}
                  permissions={permissions}
                  searchActions={searchActions}
                  bridge={literatureBridge}
                  openingReader={openingReader}
                  read={arrival.current}
                  incoming={obj}
                  focus={focus}
                  open={openSafe}
                  create={create}
                  act={act}
                  refresh={refresh}
                  rev={rev}
                />
              ) : exploring ? (
                <ExplorationDesk read={arrival.current} key={app.library_id+(obj?.id||"")} project={obj} headerHost={headerHost} permissions={permissions}
                   open={openSafe} library={app.library_id} rev={rev} focus={focus} assistant={assistant} showAssistant={showAssistant}
                   onContext={setExplorationContext} act={act} quick={()=>M("explore-capture")} ask={(text:string)=>{Q({text,explorePrompt:true});revealAssistant()}} />
              ) : researchDesk ? (
                <ResearchDesk read={arrival.current} permissions={permissions} headerHost={headerHost} project={obj} open={openSafe} onFile={setEditorFile}
                  ask={clip => { Q(clip); revealAssistant(); }}
                  library={app.library_id} rev={rev} refresh={refresh} />
              ) : writingDesk ? (
                <WritingDesk headerHost={headerHost} read={arrival.current} permissions={permissions} key={obj?.id || "shelf"} project={obj} open={openSafe} back={()=>act(back)}
                  onFile={setEditorFile} rev={rev} assistant={assistant} showAssistant={showAssistant}
                  ask={text=>{ Q(typeof text === "string" ? {text,writingPrompt:true} : text); revealAssistant(); }} />
              ) : work && obj ? (
                <>
                  <button className="back" onClick={() => act(back)}>
                    <ArrowLeft size={14} />
                    {root && root.id !== obj.id
                      ? root.title
                      : t("返回{name}", { name: t(navName) })}
                  </button>
                  <Title
                    title={obj.title}
                    sub={L(obj.kind)}
                    action={
                      <Button onClick={() => M("link")}>
                        <Link2 size={14} />
                        {t("关联")}
                      </Button>
                    }
                  />
                  <div className="object-policy">
                    {["project", "course"].includes(root?.kind) &&
                      obj.id !== root.id && (
                        <Button
                          onClick={() =>
                            create(
                              root.kind === "course"
                                ? "learningRecord"
                                : "researchRecord",
                            )
                          }
                        >
                          {t("添加相关记录")}
                        </Button>
                      )}
                  </div>
                  {obj.kind === "work" ? (
                    <Button primary onClick={() => openSafe(obj, focus)}>
                      {t("在阅读器打开")}
                    </Button>
                  ) : [
                      "manuscript",
                      "note",
                      "equation",
                      "understanding",
                      "concept",
                    ].includes(obj.kind) ? (
                    <Editor
                      obj={obj}
                      onFile={setEditorFile}
                      key={obj.id}
                      act={act}
                      refresh={refresh}
                      ask={ask}
                    />
                  ) : (
                    <RecordDetail
                      obj={obj}
                      root={root}
                      act={act}
                      refresh={refresh}
                      create={create}
                      open={openSafe}
                    />
                  )}
                  {obj.kind === "comparison" && (
                    <Comparison
                      obj={obj}
                      act={act}
                      refresh={refresh}
                      open={openSafe}
                    />
                  )}
                  {obj.kind === "equation" && (
                    <Equation obj={obj} act={act} refresh={refresh} />
                  )}
                  {obj.kind === "outcome" && (
                    <Outcome
                      obj={obj}
                      act={act}
                      refresh={refresh}
                      create={create}
                    />
                  )}
                  {obj.kind === "person" && (
                    <Author
                      obj={obj}
                      act={act}
                      refresh={refresh}
                      open={openSafe}
                    />
                  )}
                  {obj.kind === "collection" && (
                    <Collection
                      obj={obj}
                      act={act}
                      refresh={refresh}
                      open={openSafe}
                    />
                  )}
                </>
              ) : page === "literature" ? (
                <Library
                  open={openSafe}
                  create={create}
                  act={act}
                  refresh={refresh}
                  rev={rev}
                  counts={app.counts}
                  askBatch={(ids) => {
                    Q({ batch: ids });
                    S(true);
                  }}
                />
              ) : work ? (
                <AreaList
                  workspace={page}
                  create={create}
                  open={openSafe}
                  rev={rev}
                />
              ) : page === "jobs" ? (
                <Jobs />
              ) : page === "settings" ? (
                <Settings
                  openProject={(row) => row.kind === "library" ? act(() => go("literature")) : openSafe(row)}
                  app={app}
                  languageSelect={languageSelect}
                  chatTextSize={chatTextSize}
                  chooseChatTextSize={(value: string) => {
                    localStorage.setItem(chatTextSizeKey, value);
                    setChatTextSize(value);
                  }}
                  setup={() => M("setup")}
                  act={act}
                  refresh={refresh}
                  rev={rev}
                />
              ) : null}
            </div>
          </React.Suspense>}
        </main>
        {page === "literature" && !literatureDesk && <DetailsToggle />}
        {work && !literatureDesk && !taskView && (
          <div
            id="module-assistant"
            className="module-assistant"
            hidden={!assistant}
          >
            <AssistantDivider writing={page === "writing"} />
            <Assistant
              key={app.library_id + ":" + page}
              read={arrival.current}
              workspace={page}
              root={root}
              obj={obj}
              context={{screen: {scope: root?.id, object: obj?.id,
                ...(exploring && explorationContext.project===obj?.id && {exploration:explorationContext}),
                file: editorFile?.owner === obj?.id ? editorFile?.name : undefined,
                ...(page === "writing" && editorFile?.owner === obj?.id && editorFile?.writing),
                ...(page === "research" && editorFile?.owner === obj?.id && editorFile?.paper &&
                  {paper: editorFile.paper, asset: editorFile.asset, section: editorFile.section}),
                selection: page==="research" && editorFile?.owner === obj?.id ? editorFile?.selection : undefined}}}
              selection={selection}
              setSelection={Q}
              open={openSafe}
              rev={rev}
              refresh={refresh}
              act={act}
            />
          </div>
        )}
        {page === "literature" && <BottomPanel
          rev={rev}
          refresh={refresh}
          act={act}
          open={(o, at) => {
            if (literatureDesk && literatureBridge.current)
              return act(() => literatureBridge.current.source(o, at));
            return act(() => open(o, at, true));
          }}
          acquire={(w) => {
            if (literatureDesk && literatureBridge.current)
              literatureBridge.current.acquire(w);
            else {
              openSafe(w, { acquire: true });
            }
          }}
        />}
        <ContextMenu />
        {modal === "explore-capture" && <React.Suspense fallback={null}><QuickCapture library={app.library_id} page={page}
          root={root} obj={obj} editor={editorFile} context={explorationContext} selection={selection}
          currentWork={literatureDesk ? literatureBridge.current?.captureOrigin?.() : undefined}
          close={()=>M("")} done={()=>{M(""); refresh();}} /></React.Suspense>}
        {modal === "search" && (
          <GlobalSearch quick={()=>M("explore-capture")}
            close={() => M("")}
            open={(o, at) => act(() => open(o, at, true))}
          />
        )}
        {modal === "setup" && (
          <FirstUse
            app={app}
            languageSelect={languageSelect}
            finish={(changes: Row, target: string) =>
              act(async () => {
                await api("settings", "PATCH", { ...changes, onboarded: true });
                if (target) await go(target);
                else M("");
                refresh();
              })
            }
          />
        )}
        {modal === "create" && (
          <CreateForm
            kind={kind}
            root={root}
            obj={obj}
            templates={app.templates}
            close={() => M("")}
            act={act}
            done={(o) => {
              M("");
              refresh();
              openSafe(o);
            }}
          />
        )}
        {modal === "link" && obj && (
          <LinkForm obj={obj} close={() => M("")} refresh={refresh} act={act} />
        )}
        <FileShare onError={Y} />
        {toast && (
          <div className="toast" role="alert">
            {t(toast)}
            <button onClick={() => Y("")} aria-label={t("关闭")}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </WorkbenchContext.Provider>
  );
  return (
    <AppearanceProvider page={page} key={app.library_id} library={app.library_id} preferences={app.preferences} onError={Y}>
      {workbench}
    </AppearanceProvider>
  );
}
const launch = new URLSearchParams(window.location.search);
createRoot(document.getElementById("root")!).render(launch.has("researchAccess")
  ? <ResearchAccessWindow project={launch.get("researchAccess") || ""} folder={launch.get("folder") || ""} />
  : <App />);
