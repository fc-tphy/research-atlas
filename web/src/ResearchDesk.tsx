import { canStartDrag } from "./primaryDrag";
import { listenForFile } from "./linkTargets";
import { visiblePoll } from "./visiblePoll";
import { useDesk } from "./workspaceUI";
import { ThemeBackdrop } from "./appearance";
import { atButton, Nearby, NearbyTitle } from "./Nearby";
import { onDemand } from "./onDemand";
import { useNameEditor, type RenameTitle } from "./NameEditor";
import { useProjectSurface } from "./liveContext";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ResearchEnvironments, RuntimeRequest } from "./ResearchEnvironments";
import ResearchPackages from "./ResearchPackages";
import { packageScope } from "./runtimeScreen";
import {
  Cpu,
  ChevronDown,
  ChevronRight,
  Pencil,
  Code2,
  File,
  FilePlus2,
  FileText,
  FlaskConical,
  Folder,
  FolderOpen,
  FolderPlus,
  Info,
  ListTree,
  Package,
  Plus,
  Settings2,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-react";
import { api, Button, Busy, L, Modal, Row, stamp } from "./shared";
import { t } from "./locale";
import ResearchExplorer from "./ResearchExplorer";
import { openFileAccess } from "./ResearchAccessPanel";
import { AiPermissions } from "./AiPermissions";
import { base, tr as bilingual } from "./writingUtils";
import { ProjectLinks } from "./ProjectLinks";
import {
  absolutePath,
  FileResult,
  migrateDrafts,
} from "./researchExplorerPaths";
import { viewName } from "./catalogNames";
import {
  ResearchDocument,
  ResearchRunPanel,
  ResearchReferences,
  ResearchPaper,
} from "./ResearchFiles";
import {
  openFile,
  focusOrOpenFile,
  paperPrefix,
  folderPrefix,
  readLayout,
  remapFiles,
  type Layout,
} from "./researchLayout";
import {
  readProjectFile,
  projectFileRoute,
  usePdfComparison,
  useTabRead,
} from "./useTabRead";
import { rememberResearchFolder } from "./workspaceArrival";
import { ResearchTabs } from "./ResearchTabs";
import { pairTexTabs } from "./texTabs";
import { LocalFolderActions, ProjectControls, ProjectSections } from "./ProjectSidebar";
import "./research-desk.css";
import { MachineTree, useMachines } from "./ResearchMachines";
import { ResearchTransfers } from "./ResearchTransfer";
import {
  CatalogAction,
  ProjectFolders,
  ProjectTable,
  useProjectCatalog,
} from "./ProjectCatalog";

const nameOf = (path: string, papers: Row[] = []) =>
  path.startsWith(paperPrefix)
    ? papers.find((p) => p.id === path.slice(paperPrefix.length))?.title ||
      t("课题文献")
    : path.split("/").pop();
export { SmallAction, PaneClose } from "./WorkspacePanes";
import {
  WorkspacePanes,
  SmallAction,
  PaneClose,
  type PaneProps,
} from "./WorkspacePanes";
function ProjectForm({ index, current, mode, done, close }: any) {
  const [title, setTitle] = useState(current?.project.title || "");
  const [view, setView] = useState("");
  const [folder, setFolder] = useState<Row | null>(null);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const request = useRef(crypto.randomUUID());
  async function choose() {
    try {
      const pick = await api("research-space/choose-folder", "POST", {});
      if (!pick.cancelled) {
        setFolder(pick);
        if (!title.trim()) setTitle(pick.title);
      }
    } catch (e) {
      setError(e.message);
    }
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const edit = mode === "edit";
      const result = await api(
        edit ? "research-space/" + current.project.id : "research-space",
        edit ? "PATCH" : "POST",
        {
          title: title.trim(),
          view: view || undefined,
          create_directory: !!view,
          rev: current?.project.rev,
          existing: mode === "bind" ? current.project.id : undefined,
          folder_token: folder?.folder_token,
          request_id: request.current,
        },
      );
      await done(result);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        mode === "edit"
          ? "课题设置"
          : mode === "bind"
            ? "连接课题工作区"
            : "新建课题"
      }
      close={close}
    >
      <form className="rs-form" onSubmit={submit}>
        <label>
          {t("本地文件夹")}
          <Button onClick={choose}>
            <FolderOpen size={15} />
            {folder?.path || current?.root || t("选择本地文件夹")}
          </Button>
          {!folder && !current?.root && (
            <small>{t("留空时，Atlas 会为课题创建本地文件夹。")}</small>
          )}
        </label>
        <label>
          {t("课题名称")}
          <input
            required
            autoFocus
            value={title}
            maxLength={200}
            disabled={mode === "bind"}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        {mode !== "edit" && (
          <label>
            {t("文献分类标准")}
            <select
              aria-label={t("文献分类标准")}
              value={view}
              onChange={(e) => setView(e.target.value)}
            >
              <option value="">
                {bilingual("No folder yet", "暂不关联目录")}
              </option>
              {index.schemes.map((v) => (
                <option key={v.id} value={v.id}>
                  {viewName(v)}
                </option>
              ))}
            </select>
            {view && (
              <small>{t("本课题的同名文献目录将保存在此分类下。")}</small>
            )}
          </label>
        )}
        {folder?.readonly && <small>{t("系统仅允许读取此文件夹。")}</small>}
        {error && <p role="alert">{error}</p>}
        <footer>
          <Button onClick={close}>{t("取消")}</Button>
          <Button primary type="submit" disabled={busy || !title.trim()}>
            {t(mode === "edit" ? "保存" : mode === "new" ? "创建" : "打开")}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
const fileKinds = [
  ["file", "任意格式", ""],
  ["template", "从模板文件创建", ""],
  ["md", "Markdown", ".md"],
  ["qmd", "Quarto", ".qmd"],
  ["rmd", "R Markdown", ".Rmd"],
  ["py", "Python", ".py"],
  ["ipynb", "Jupyter", ".ipynb"],
  ["cdb", "Cadabra", ".cdb"],
  ["cnb", "Cadabra Notebook", ".cnb"],
  ["sage", "SageMath", ".sage"],
  ["wl", "Wolfram Language", ".wl"],
  ["nb", "Mathematica Notebook", ".nb"],
  ["mac", "Maxima", ".mac"],
  ["form", "FORM", ".frm"],
  ["julia", "Julia", ".jl"],
  ["pluto", "Pluto Notebook", ".jl"],
  ["r", "R", ".R"],
  ["js", "JavaScript", ".js"],
  ["sh", "Shell", ".sh"],
  ["c", "C", ".c"],
  ["cpp", "C++", ".cpp"],
  ["fortran", "Fortran", ".f90"],
  ["tex", "LaTeX", ".tex"],
  ["folder", "文件夹", ""],
];
function FileForm({
  prefix,
  root,
  parent,
  initial,
  folderKey,
  close,
  done,
}: {
  prefix: string;
  root: string;
  parent: string;
  initial: string;
  folderKey: string;
  close: () => void;
  done: (path: string, directory: boolean) => void | Promise<void>;
}) {
  const [kind, setKind] = useState(initial),
    [name, setName] = useState(""),
    [err, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [template, setTemplate] = useState<File | null>(null);
  const destination = absolutePath(root, parent);
  const extension = fileKinds.find(([id]) => id === kind)?.[2] || "";
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    let relative = name.trim();
    const parts = relative.split("/");
    const leaf = parts.at(-1);
    if (
      !leaf ||
      relative.startsWith("/") ||
      leaf === "." ||
      parts.includes("..")
    ) {
      setError(t("请输入目标目录内的相对名称"));
      return;
    }
    if (extension && !relative.toLowerCase().endsWith(extension.toLowerCase()))
      relative += extension;
    setBusy(true);
    setError("");
    try {
      let encoded: string | undefined;
      if (kind === "template" && template) {
        if (template.size > 64 * 1024 * 1024)
          throw new Error(t("模板文件最多 64 MiB"));
        encoded = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(new Error(t("模板文件无效")));
          reader.readAsDataURL(template);
        });
      }
      const plutoId = kind === "pluto" ? crypto.randomUUID() : "";
      const initialText =
        kind === "pluto"
          ? "### A Pluto.jl notebook ###\n# v0.20.0\n\nusing Markdown\nusing InteractiveUtils\n\n# ╔═╡ " +
            plutoId +
            "\nbegin\n\nend\n\n# ╔═╡ Cell order:\n# ╠═" +
            plutoId +
            "\n"
          : kind === "rmd"
            ? "```{r}\n\n```\n"
            : kind === "qmd"
              ? "```{python}\n\n```\n"
              : "";
      const saved = await api(prefix + "/file", "PUT", {
        path: parent ? parent + "/" + relative : relative,
        create_in: parent,
        folder_key: folderKey,
        directory: kind === "folder",
        text: initialText,
        template: encoded,
      });
      await done(saved.path, kind === "folder");
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <Modal title="新建文件或文件夹" close={close}>
      <form className="rs-form" onSubmit={submit}>
        <div className="rs-create-destination">
          <FolderOpen size={15} aria-hidden="true" />
          <span>{t("目标目录")}</span>
          <bdi dir="ltr" title={destination}>
            {destination}
          </bdi>
        </div>
        <label>
          {t("类型")}
          <select
            aria-label={t("类型")}
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            {fileKinds.map((f) => (
              <option key={f[0]} value={f[0]}>
                {t(f[1])}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t(kind === "folder" ? "文件夹名称" : "文件名")}
          <input
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              kind === "file"
                ? "results.csv"
                : kind === "md"
                  ? "derivation.md"
                  : kind === "folder"
                    ? "calculations"
                    : "analysis" + extension
            }
          />
        </label>
        {kind === "template" && (
          <label>
            {t("模板文件")}
            <input
              type="file"
              required
              onChange={(e) => {
                const file = e.target.files?.[0] || null;
                setTemplate(file);
                if (file && (!name.trim() || name.endsWith("/")))
                  setName(name.trim() ? name + file.name : file.name);
              }}
            />
          </label>
        )}
        {err && <p role="alert">{err}</p>}
        <footer>
          <Button
            primary
            type="submit"
            disabled={
              busy ||
              !name.trim() ||
              name.trimEnd().endsWith("/") ||
              (kind === "template" && !template)
            }
          >
            {t("创建")}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

export function ResearchDesk({
  read = api,
  permissions,
  headerHost,
  project,
  open,
  onFile,
  ask,
  library,
  rev,
  refresh,
}: any) {
  const [index, I] = useState<Row | null>(
      () => read.peek?.("research-space") ?? null,
    ),
    [data, D] = useState<Row | null>(() =>
      project ? (read.peek?.("research-space/" + project.id) ?? null) : null,
    ),
    [err, E] = useState(""),
    [modal, M] = useState("");
  const [serial, U] = useState(0);
  const [runtime, configureRuntime] = useState<
    (RuntimeRequest & { packages?: boolean }) | null
  >(null);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const machines = useMachines(library, project?.id);
  const peer = machines.selected;
  const remoteButton = machines.open;
  useEffect(() => configureRuntime(null), [machines.active]);
  useEffect(() => configureRuntime(null), [project?.id, data?.folder_key]);
  const [choosing, setChoosing] = useState(false),
    chooser = useRef(false);
  async function chooseFolder(rebind = false) {
    if (chooser.current) return;
    chooser.current = true;
    setChoosing(true);
    E("");
    try {
      const pick = await api(
        "research-space/choose-folder" +
          (data?.available && data?.project?.id
            ? "?project=" + encodeURIComponent(data.project.id)
            : ""),
        "POST",
        {},
      );
      if (pick.cancelled) return;
      const result = rebind
        ? await api("research-space/" + data.project.id, "PATCH", {
            rev: data.project.rev,
            folder_token: pick.folder_token,
          })
        : await api("research-space", "POST", {
            folder_token: pick.folder_token,
            create_directory: false,
            request_id: crypto.randomUUID(),
          });
      machines.select("");
      if (result.id !== project?.id) await open(result);
      U((n) => n + 1);
    } catch (e) {
      E(e.message);
    } finally {
      chooser.current = false;
      setChoosing(false);
    }
  }
  useLayoutEffect(() => {
    let live = true;
    Promise.all([
      read("research-space"),
      project ? read("research-space/" + project.id) : Promise.resolve(null),
    ])
      .then(([i, d]) => {
        if (live) {
          I(i);
          D(d);
        }
      })
      .catch((e) => {
        if (live) E(e.message);
      });
    return () => {
      live = false;
    };
  }, [project?.id, rev, serial]);
  useEffect(() => {
    if (data || err) read.dropUnused?.();
  }, [data, err, read]);
  const ready = index && (!project || data?.project.id === project.id);
  const localBound = ready && !!project && data.bound;
  const RuntimeDialog = runtime?.packages
    ? ResearchPackages
    : ResearchEnvironments;
  return (
    <div className="rs-desk">
      {(ready || err) && (
        <AiPermissions
          key={(project?.id || "") + (data?.folder_key || "")}
          {...permissions}
          research={
            data?.bound && data.project.id === project?.id ? data : null
          }
          onLocationChange={() => U((n) => n + 1)}
        />
      )}
      {headerHost &&
        createPortal(
          <div className="rs-runtime-tools">
            <button
              className="rs-global-runtime"
              aria-label={t("运行环境")}
              title={t("运行环境")}
              onClick={(e) =>
                peer
                  ? remoteButton(e.currentTarget, "tools")
                  : configureRuntime({ family: "jupyter" })
              }
            >
              <Cpu size={15} />
              <span>{t("运行环境")}</span>
            </button>
            <button
              className="rs-global-runtime"
              aria-label={t("包管理")}
              title={t("包管理")}
              onClick={(e) =>
                peer
                  ? remoteButton(e.currentTarget, "packages")
                  : configureRuntime({
                      ...packageScope(project?.id),
                      packages: true,
                    })
              }
            >
              <Package size={15} />
              <span>{t("包管理")}</span>
            </button>
            <button
              className="rs-global-runtime rs-ssh-button"
              data-atlas-project={project?.id || ""}
              data-ssh-state={!peer ? "local" : machines.activeLost ? "disconnected" : "connected"}
              data-ssh-host={peer && peer.ai_read !== false ? peer.host : undefined}
              data-ssh-port={peer && peer.ai_read !== false ? peer.port : undefined}
              data-ssh-folder={peer && peer.ai_read !== false ? peer.root : undefined}
              aria-expanded={machines.menu?.type === "connect"}
              title={peer ? "Remote SSH · " + peer.host : "Remote SSH"}
              aria-label="Remote SSH"
              aria-pressed={machines.connected}
              onClick={(e) => remoteButton(e.currentTarget, "connect")}
            >
              <SquareTerminal size={15} />
              <span>
                Remote SSH
                {machines.connected ? " · " + machines.peers.length : ""}
              </span>
            </button>
          </div>,
          headerHost,
        )}
      {runtime && (
        <RuntimeDialog
          initialFamily={runtime.family}
          scope={{
            ...(data?.available && data.project.id === project?.id
              ? { project: project.id, folder_key: data.folder_key }
              : {}),
            ...(runtime.path
              ? { path: runtime.path, kernel: runtime.kernel }
              : {}),
          }}
          close={() => configureRuntime(null)}
          changed={() => setRuntimeRevision((n) => n + 1)}
        />
      )}
      {err && (
        <div className="rs-error" role="alert">
          {err}
          <SmallAction label="关闭" onClick={() => E("")}>
            <X size={14} />
          </SmallAction>
        </div>
      )}
      <div
        className={
          machines.connected ? "rs-workspace rs-machine-space" : "rs-solo"
        }
      >
        <ResearchTransfers
          peers={machines.peers}
          local={ready && data?.bound ? data : undefined}
          reload={() => U((x) => x + 1)}
        >
          {machines.connected && (
            <MachineTree
              machines={machines}
              folder={localBound ? data.root : undefined}
            >
              <TreeSizer saved={machines.width} save={machines.save} />
            </MachineTree>
          )}
          {machines.panels}
          {!localBound &&
            machines.connected &&
            machines.localHeader &&
            createPortal(
              <LocalFolderActions
                choosing={choosing}
                choose={() => chooseFolder()}
                hide={() => machines.hide(true)}
              />,
              machines.localHeader,
            )}
          {!localBound ? (
            <div className="rs-local-surface" hidden={!!peer}>
              {machines.hidden && machines.connected && (
                <Button onClick={() => machines.hide(false)}>
                  {t("展开目录")}
                </Button>
              )}
              {!ready ? (
                !err && <Busy />
              ) : (
                <div className="rs-landing">
                  <div className="rs-landing-head">
                    <div>
                      <FlaskConical size={22} />
                      <h1>{project ? project.title : t("课题研究")}</h1>
                    </div>
                    <div className="rs-actions">
                      {(!machines.connected || machines.hidden) && (
                        <Button
                          disabled={choosing}
                          onClick={() => chooseFolder()}
                        >
                          <FolderOpen size={15} />
                          {t("打开文件夹…")}
                        </Button>
                      )}
                      <Button
                        primary
                        onClick={() => M(project ? "bind" : "new")}
                      >
                        <Plus size={15} />
                        {t(project ? "连接课题工作区" : "新建课题")}
                      </Button>
                    </div>
                  </div>
                  {!project && (
                    <>
                      <h2>{t("近期课题")}</h2>
                      <div className="rs-project-list">
                        {index.projects.map((p) => (
                          <button
                            key={p.id}
                            onClick={() => open({ ...p, kind: "project" })}
                          >
                            <Folder size={17} />
                            <strong>{p.title}</strong>
                            <time>{stamp(p.updated)}</time>
                            <ChevronRight size={14} />
                          </button>
                        ))}
                        {!index.projects.length && (
                          <p className="rs-muted">
                            {t("新建课题，即可整理文献、撰写笔记并运行计算。")}
                          </p>
                        )}
                      </div>
                    </>
                  )}
                  {project && (
                    <p className="rs-muted">
                      {t("为已有课题选择文献分类，启用文件与计算工作区。")}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <ProjectWorkspace
              key={library + ":" + project.id + ":" + data.folder_key}
              read={read}
              {...{
                data,
                index,
                open,
                onFile,
                ask,
                library,
                rev,
                serial,
                choosing,
                chooseFolder,
                configureRuntime,
                runtimeRevision,
              }}
              machines={machines}
              onProject={M}
              refresh={refresh}
              reload={() => U((x) => x + 1)}
              onError={E}
            />
          )}
          {ready && modal && (
            <ProjectForm
              mode={modal}
              index={index}
              current={["edit", "bind"].includes(modal) ? data : null}
              close={() => M("")}
              done={async (result) => {
                M("");
                machines.select("");
                await open(result);
                U((x) => x + 1);
                if (modal === "edit") refresh();
              }}
            />
          )}
        </ResearchTransfers>
      </div>
    </div>
  );
}

// Sizing the tree must not remount or reconcile every editor and notebook
// cell. Keep live geometry local to the separator and persist only on commit.
function TreeSizer({
  saved,
  save,
}: {
  saved?: number;
  save: (width?: number) => void;
}) {
  const sash = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLElement | null>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = (workspace.current =
      sash.current?.closest<HTMLElement>(".rs-workspace"));
    if (!el) return;
    const measure = () => setAvailableWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const minTree = Math.min(132, Math.floor(availableWidth * 0.37));
  const maxTree = Math.floor(
    Math.min(
      availableWidth * 0.64,
      availableWidth - Math.min(240, availableWidth * 0.48),
    ),
  );
  const bounded = (width: number) =>
    Math.max(minTree, Math.min(width, maxTree));
  const treeWidth = bounded(
    dragWidth ?? saved ?? Math.min(218, Math.round(availableWidth * 0.24)),
  );
  const widthAt = (x: number) =>
    bounded(Math.round(x - workspace.current.getBoundingClientRect().left));
  const rememberWidth = (width: number) => save(bounded(width));
  useLayoutEffect(() => {
    if (availableWidth)
      workspace.current?.style.setProperty("--rs-tree-width", treeWidth + "px");
  }, [availableWidth, treeWidth, workspace]);
  return (
    <div
      ref={sash}
      className="rs-tree-sash"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t("调整目录宽度")}
      aria-valuemin={minTree}
      aria-valuemax={maxTree}
      aria-valuenow={treeWidth}
      onDoubleClick={() => save(undefined)}
      onKeyDown={(e) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        rememberWidth(
          e.key === "Home"
            ? minTree
            : e.key === "End"
              ? maxTree
              : treeWidth + (e.key === "ArrowRight" ? 16 : -16),
        );
      }}
      onPointerDown={(e) => {
        if (canStartDrag(e)) {
          e.preventDefault();
          if (e.nativeEvent.isTrusted) e.currentTarget.setPointerCapture(e.pointerId);
        }
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          setDragWidth(widthAt(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!e.nativeEvent.isTrusted) {
          if (canStartDrag(e)) rememberWidth(widthAt(e.clientX));
          return;
        }
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          rememberWidth(widthAt(e.clientX));
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      onLostPointerCapture={() => setDragWidth(null)}
    />
  );
}

function ProjectWorkspace({
  machines,
  read,
  data,
  index,
  open,
  onFile,
  ask,
  library,
  rev,
  serial,
  choosing,
  chooseFolder,
  configureRuntime,
  runtimeRevision,
  onProject,
  refresh,
  reload,
  onError,
}: any) {
  const pid = data.project.id,
    prefix = "research-space/" + pid,
    legacyKey = "atlas-research:" + library + ":" + pid,
    key = legacyKey + ":" + data.folder_key;
  const [layout, S] = useState<Layout>(() =>
      readLayout(key, data.legacy_layout ? legacyKey : undefined),
    ),
    [fileForm, B] = useState<{ initial: string; parent: string } | null>(null);
  const comparingPdfs = React.useMemo(() => {
    const pdfs = layout.tabs.filter((t) => /\.pdf$/i.test(t.path));
    return (
      pdfs.length > 1 &&
      layout.panes.some((p) => pdfs.some((t) => t.id === p.tab))
    );
  }, [layout.tabs, layout.panes]);
  usePdfComparison(comparingPdfs);
  const handoff = useTabRead(
    layout,
    key,
    (path) =>
      path.startsWith(":")
        ? ""
        : projectFileRoute(prefix, path, data.folder_key),
    (path, signal) => readProjectFile(prefix, path, data.folder_key, signal),
  );
  useProjectSurface(
    pid,
    { library, prefix, folderKey: data.folder_key, legacy: data.legacy_layout },
    layout,
    key,
  );
  const catalog = useProjectCatalog(pid, rev + ":" + serial, reload, onError);
  const { editTitle, titlePopup, renameActions } = useNameEditor();
  const renameProject: RenameTitle = (anchor) =>
    editTitle({
      anchor,
      label: t("重命名课题"),
      value: data.project.title,
      path: data.root,
      save: async (title) => {
        await api(prefix, "PATCH", { title, rev: data.project.rev });
        refresh();
      },
    });
  const [selectedPaper, selectPaper] = useState<string | null>(null);
  const [terminalAt, setTerminalAt] = useState<{
    debug?: string;
    path: string;
    nonce: number;
  } | null>(null);
  const [rootRows, setRootRows] = useState(data.files),
    [treeTick, tick] = useState(0);
  const lastRuntimeRevision = useRef(runtimeRevision);
  useEffect(() => {
    if (lastRuntimeRevision.current === runtimeRevision) return;
    lastRuntimeRevision.current = runtimeRevision;
    tick((n) => n + 1);
  }, [runtimeRevision]);
  const [reveal, revealItem] = useState<{
    path: string;
    expand?: boolean;
  } | null>(null);
  const clearReveal = useCallback(() => revealItem(null), []);
  const ui = useDesk();
  const treeVisible = ui.focusPanels ? !!ui.focusPanels.directory :
    machines.connected ? !machines.hidden : layout.sidebar;
  function showTree(visible: boolean) {
    if (ui.focusPanels) ui.revealPanel("directory", visible);
    else if (machines.connected) machines.hide(!visible);
    else S((old) => ({ ...old, sidebar: visible }));
  }
  useEffect(() => {
    if (!treeVisible || !data.available) return;
    return visiblePoll(() => tick((n) => n + 1), 5000, { focus: true });
  }, [treeVisible, data.available]);
  // The project snapshot already contains the root directory. Reuse it until
  // a file operation, a focus event or the existing polling interval refreshes it.
  const lastListing = useRef(data.files);
  useEffect(() => {
    if (data.files !== lastListing.current) {
      lastListing.current = data.files;
      setRootRows(data.files);
      return;
    }
    if (!treeTick) return;
    if (!data.available) {
      setRootRows([]);
      return;
    }
    const controller = new AbortController();
    api(
      prefix + "/tree?" + new URLSearchParams({ folder_key: data.folder_key }),
      "GET", undefined, controller.signal,
    )
      .then((rows) => {
        if (controller.signal.aborted) return;
        setRootRows((old) => old?.length === rows.length &&
          rows.every((r, i) => r.path === old[i].path && r.stamp === old[i].stamp && r.dir === old[i].dir)
          ? old : rows);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e.status === 404) reload();
        else onError(e.message);
      });
    return () => controller.abort();
  }, [prefix, treeTick, data.files, data.available, data.folder_key]);
  const fileFormAt = (initial: string, parent: string) =>
    B({ initial, parent });
  const explorerReveal = (path: string, expand = false) => {
    showTree(true);
    selectPaper(null);
    revealItem({ path, expand });
  };
  function openSide(path: string) {
    machines.select("");
    S((old) => openFile(old, path, true));
  }
  function changeFiles(result: FileResult) {
    try {
      migrateDrafts(
        {
          library,
          prefix,
          folderKey: data.folder_key,
          legacy: data.legacy_layout,
        },
        result,
      );
    } catch (e) {
      onError(t("浏览器草稿未能迁移，原草稿仍保存在此设备。"));
    }
    S((old) => remapFiles(old, result));
    tick((n) => n + 1);
    reload();
  }
  const [noteInsert, N] = useState<{
    path: string;
    value: string;
    nonce: number;
  } | null>(null);
  const [records, Records] = useState<Row[]>([]),
    [recordForm, RForm] = useState(false),
    [recordTitle, RT] = useState("");
  const [overviewOpen, setOverviewOpen] = useState<ReturnType<
    typeof atButton
  > | null>(null);
  const activePaneId = layout.panes[layout.active].id;
  const active =
    layout.tabs.find((t) => t.id === layout.panes[layout.active].tab)?.path ||
    "";
  useEffect(() => {
    if (machines.active) return;
    const toggle = (e: KeyboardEvent) => {
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.code === "Backquote" &&
        !(e.target instanceof Element && e.target.closest("[data-atlas-window]")) &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        e.preventDefault();
        S((old) => ({
          ...old,
          panel: !(old.panel && old.panelTab === "terminal"),
          panelTab: "terminal",
        }));
      }
    };
    window.addEventListener("keydown", toggle, true);
    return () => window.removeEventListener("keydown", toggle, true);
  }, [machines.active]);
  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(layout));
    rememberResearchFolder(
      library,
      pid,
      data.folder_key,
      /\.pdf$/i.test(active),
    );
  }, [key, layout, library, pid, data.folder_key, active]);
  useEffect(() => {
    if (!active.startsWith(paperPrefix))
      onFile(
        !active || active.startsWith(folderPrefix)
          ? null
          : { owner: pid, name: active },
      );
    return () => onFile(null);
  }, [pid, active, activePaneId, onFile]);
  useEffect(() => {
    if (!overviewOpen) return;
    let live = true;
    api("research-space/" + pid + "/records")
      .then((r) => {
        if (live) Records(r);
      })
      .catch((e) => {
        if (live) onError(e.message);
      });
    return () => {
      live = false;
    };
  }, [pid, rev, serial, overviewOpen]);
  const show = useCallback(
    (path: string) => {
      machines.select("");
      S((old) => focusOrOpenFile(old, path));
    },
    [machines.select],
  );
  const [linkFocus, setLinkFocus] = useState<{path:string; page:number} | null>(null);
  useEffect(() => {
    if (linkFocus && linkFocus.path !== active) setLinkFocus(null);
  }, [active,linkFocus]);
  useEffect(() => listenForFile("research", pid, ({relative,page}) => {
    if (!data.available || machines.active || relative.startsWith(":")) return false;
    show(relative);
    setLinkFocus(page ? {path:relative,page} : null);
    return true;
  }), [pid, show, data.available, machines.active]);
  const onTexOutput = useCallback((source: string, output: string) => {
    S((old) =>
      old.tabs.some((t) => t.path === source)
        ? pairTexTabs(old, source, output, base(source), true)
        : old,
    );
  }, []);
  const visitRun = (job: string, inline = false) => {
    setOverviewOpen(null);
    S((old) =>
      inline ? { ...old, job } : { ...old, panel: true, panelTab: "run", job },
    );
  };
  function cite(path: string) {
    const note =
      layout.tabs.find((x) => /\.(md|markdown)$/i.test(x.path))?.path ||
      data.files.find((f) => /\.(md|markdown)$/i.test(f.path))?.path;
    if (!note) {
      onError(t("请先打开一份课题 Markdown 笔记。"));
      return;
    }
    show(note);
    N({
      path: note,
      value:
        "\n[" +
        path.split("/").pop() +
        "](#atlas-file=" +
        encodeURIComponent(path) +
        ")\n",
      nonce: Date.now(),
    });
  }
  function editorPane({ path, pane, slot, close: closePane }: PaneProps) {
    return (
      <>
        {!path ? (
          <div className="rs-empty-editor">
            <ThemeBackdrop />
            <PaneClose close={closePane} corner />
            <div className="rs-welcome">
              <FileText size={23} strokeWidth={1.25} />
              <p>{t("从左侧目录打开文件或文献。")}</p>
            </div>
          </div>
        ) : path.startsWith(folderPrefix) ? (
          <ProjectTable
            catalog={catalog}
            readerSlot={pane.id}
            id={path.slice(folderPrefix.length)}
            open={(r) => {
              if (!r.asset) return show(paperPrefix + r.id);
              machines.select("");
              S(old => openFile({ ...old, active: slot }, paperPrefix + r.id));
            }}
            side={(r) => openSide(paperPrefix + r.id)}
            close={closePane}
            navigate={open}
            ask={ask}
          />
        ) : path.startsWith(paperPrefix) ? (
          <ResearchPaper
            key={path}
            work={path.slice(paperPrefix.length)}
            prefix={prefix}
            library={library}
            slot={pane.id}
            closePane={closePane}
            active={layout.active === slot}
            pid={pid}
            onFile={onFile}
            ask={ask}
            refresh={reload}
            onError={onError}
          />
        ) : (
          <ResearchDocument
            linkPage={layout.active === slot && linkFocus?.path === path ? linkFocus : undefined}
            initial={handoff.initial(path)}
            onPdfOpened={handoff.consumed}
            read={read}
            debugFile={(revision: string, line: number) => {
              setTerminalAt({
                path,
                nonce: Date.now(),
                debug: "debug:" + JSON.stringify({ path, revision, line }),
              });
              S((old) => ({ ...old, panel: true, panelTab: "terminal" }));
            }}
            activePane={!machines.active && layout.active === slot}
            key={path}
            {...{
              path,
              closePane,
              prefix,
              library,
              readonly: data.readonly,
              folderKey: data.folder_key,
              legacyDraft: data.legacy_layout,
              openFile: show,
              onTexOutput,
              onError,
              reload,
              visitRun,
              project: pid,
              configureRuntime,
              runtimeRevision,
            }}
            onSelection={(text: string) => {
              if (layout.active === slot)
                onFile({ owner: pid, name: path, selection: text });
            }}
            revealInTree={explorerReveal}
            insert={
              layout.active === slot && noteInsert?.path === path
                ? noteInsert
                : null
            }
            consumeInsert={() => N(null)}
          />
        )}
      </>
    );
  }
  const projectControls = (
    <ProjectControls
      id={pid}
      title={data.project.title}
      label={t("切换课题")}
      icon={FlaskConical}
      rename={renameActions(renameProject)}
      projects={index.projects}
      select={(id) => {
        machines.select("");
        if (id !== pid) open({ kind: "project", id });
      }}
      actions={[
        { id: "new", icon: Plus, label: t("新建课题") + "…", run: () => onProject("new") },
        { id: "rename", icon: Pencil, label: t("重命名课题") + "…", run: renameProject },
        { id: "overview", icon: Info, label: t("课题概览"), run: setOverviewOpen },
        { id: "settings", icon: Settings2, label: t("课题设置") + "…", run: () => onProject("edit") },
      ]}
      choosing={choosing}
      choose={() => chooseFolder()}
      hide={() => showTree(false)}
    >
      <ProjectLinks
        kind="research"
        owner={pid}
        navigate={(r) =>
          r.kind === "library-folder"
            ? show(folderPrefix + r.id)
            : open(r)
        }
        onChanged={reload}
      />
    </ProjectControls>
  );
  const tree = (
    <ProjectSections
      storageKey={key + ":tree-heights"}
      foldKey={key + ":papers-folded"}
      hasPapers={!!(catalog.attached?.views.length || data.references.length)}
      files={
        <ResearchExplorer
          renameRoot={renameProject}
          data={data}
          prefix={prefix}
          storageKey={key}
          rows={rootRows}
          revision={serial + rev + treeTick}
          active={active}
          selectionVisible={selectedPaper === null}
          onSelect={() => selectPaper(null)}
          reveal={reveal}
          onRevealed={clearReveal}
          open={(path) => {
            // Hand off notebook ownership immediately. Each cell has
            // its own editor and may still receive keyboard commands.
            if (
              machines.active ||
              layout.panes.some((p) =>
                layout.tabs.some((t) => t.id === p.tab && t.path === path),
              ) ||
              /\.ipynb$/i.test(active) ||
              /\.ipynb$/i.test(path)
            ) {
              handoff.cancel();
              show(path);
            } else
              React.startTransition(() => {
                handoff.prepare(path);
                show(path);
              });
          }}
          side={openSide}
          create={fileFormAt}
          access={openFileAccess}
          terminal={(path) => {
            machines.select("");
            setTerminalAt({ path, nonce: Date.now() });
            S((old) => ({
              ...old,
              panel: true,
              panelTab: "terminal",
            }));
          }}
          rebind={() => void chooseFolder(true)}
          choosing={choosing}
          refresh={() => tick((n) => n + 1)}
          changed={changeFiles}
          error={onError}
        />
      }
    >
      <ProjectFolders
        catalog={catalog}
        current={
          active.startsWith(folderPrefix)
            ? active.slice(folderPrefix.length)
            : ""
        }
        side={(n) => openSide(folderPrefix + n.id)}
        open={(n) => {
          selectPaper(n.id);
          show(folderPrefix + n.id);
        }}
        empty={
          <ResearchReferences
            {...{ prefix, data, reload, onError }}
            selected={selectedPaper}
            select={selectPaper}
            side={(r: Row) => openSide(paperPrefix + r.id)}
            open={(r: Row) => show(paperPrefix + r.id)}
          />
        }
      />
    </ProjectSections>
  );
  return (
    <>
      {titlePopup}
      <CatalogAction catalog={catalog} />
      {overviewOpen && (
        <Nearby floating
          className="rs-overview rs-overview-popup"
          anchor={overviewOpen}
          label={t("课题概览")}
          close={() => setOverviewOpen(null)}
        >
          <NearbyTitle className="rs-section-head"><h2>{data.project.title}</h2></NearbyTitle>
          <div className="rs-project-location" title={data.root}>
            <Folder size={14} />
            {data.root}
          </div>
          <section>
            <div className="rs-section-head">
              <h2>{t("研究问题")}</h2>
              <SmallAction
                label="添加研究问题"
                onClick={() => {
                  setOverviewOpen(null);
                  RForm(true);
                }}
              >
                <Plus size={14} />
              </SmallAction>
            </div>
            {records.length ? (
              records.map((r) => (
                <button
                  className="rs-overview-row"
                  key={r.id}
                  onClick={() => {
                    setOverviewOpen(null);
                    open(r);
                  }}
                >
                  <ListTree size={15} />
                  <span>{r.title}</span>
                  <small>{L(r.kind)}</small>
                  <ChevronRight size={13} />
                </button>
              ))
            ) : (
              <p>{t("记录这个课题要回答的问题。")}</p>
            )}
          </section>
          <section>
            <div className="rs-section-head">
              <h2>{t("最近运行")}</h2>
            </div>
            {data.runs.length ? (
              data.runs.slice(0, 6).map((r) => (
                <button
                  className="rs-overview-row"
                  key={r.id}
                  onClick={() => {
                    machines.select("");
                    visitRun(r.id);
                  }}
                >
                  <Terminal size={15} />
                  <span>{r.name}</span>
                  <small>{L(r.status)}</small>
                </button>
              ))
            ) : (
              <p>{t("运行脚本或笔记计算单元后，可在这里查看结果。")}</p>
            )}
          </section>
        </Nearby>
      )}
      {machines.connected &&
        machines.localHeader &&
        createPortal(projectControls, machines.localHeader)}
      <div className="rs-local-surface" hidden={!!machines.active}>
        <div className="rs-workspace">
          {machines.connected
            ? machines.slots[""] && createPortal(tree, machines.slots[""])
            : treeVisible && (
                <aside className="rs-tree">
                  <div className="rs-local-project">{projectControls}</div>
                  {tree}
                  <TreeSizer
                    saved={layout.sidebarWidth}
                    save={(width) =>
                      S((old) => ({ ...old, sidebarWidth: width }))
                    }
                  />
                </aside>
              )}
          <section className="rs-center">
            <ResearchTabs
              prepare={handoff.prepare}
              showSidebar={() => showTree(true)}
              layout={treeVisible === layout.sidebar ? layout : { ...layout, sidebar: treeVisible }}
              update={S}
              nameOf={(path) => {
                if (!path.startsWith(folderPrefix))
                  return nameOf(path, data.references);
                const n = catalog.find(path.slice(folderPrefix.length));
                return n ? catalog.name(n) : t("目录");
              }}
              shareTarget={(path) =>
                path.startsWith(paperPrefix)
                  ? { kind: "work", id: path.slice(paperPrefix.length) }
                  : !path.startsWith(":") && data.available
                    ? {
                        kind: "research",
                        id: pid,
                        path,
                        folder_key: data.folder_key,
                      }
                    : undefined
              }
              reveal={explorerReveal}
            />
            <WorkspacePanes
              layout={layout}
              update={S}
              storageKey={key}
              dropScope={key}
            >
              {editorPane}
            </WorkspacePanes>
            {layout.panel ? (
              <ResearchRunPanel
                {...{
                  prefix,
                  runs: data.runs,
                  fileRevision: treeTick,
                  job: layout.job,
                  panelTab: layout.panelTab,
                  folderKey: data.folder_key,
                  setTab: (panelTab: string) =>
                    S((old) => ({ ...old, panelTab })),
                  openFile: show,
                  cite,
                  visitRun,
                  reload,
                  onError,
                  layoutKey: key,
                  terminalAt,
                }}
                close={() => S((old) => ({ ...old, panel: false }))}
              />
            ) : (
              <div className="rs-bottom-strip">
                <button
                  onClick={() =>
                    S((old) => ({ ...old, panel: true, panelTab: "terminal" }))
                  }
                  title={t("切换终端") + " (Ctrl + `)"}
                >
                  <Terminal size={14} />
                  {t("终端")}
                  <ChevronDown size={11} className="rs-up" />
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
      {fileForm && (
        <FileForm
          prefix={prefix}
          root={data.root}
          {...fileForm}
          folderKey={data.folder_key}
          close={() => B(null)}
          done={async (path, dir) => {
            B(null);
            revealItem({ path, expand: dir });
            reload();
            if (!dir) show(path);
          }}
        />
      )}
      {recordForm && (
        <Modal title="添加研究问题" close={() => RForm(false)}>
          <form
            className="rs-form"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(prefix + "/records", "POST", { title: recordTitle });
                RForm(false);
                RT("");
                reload();
              } catch (err) {
                onError(err.message);
              }
            }}
          >
            <label>
              {t("研究问题")}
              <input
                autoFocus
                required
                value={recordTitle}
                onChange={(e) => RT(e.target.value)}
              />
            </label>
            <footer>
              <Button primary type="submit">
                {t("添加")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
    </>
  );
}
