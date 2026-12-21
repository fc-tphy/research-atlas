import { useFloatingWindow } from "./FloatingWindow";
import { FileImage } from "./FileImage";
import { isImageFile, isPdfFile } from "./fileTypes";
import { useFileSurface } from "./appearance";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  File,
  Folder,
  FolderOpen,
  Link2,
  Plus,
  Search,
  Unlink,
  X,
} from "lucide-react";
import { api } from "./shared";
import { tr } from "./writingUtils";
import { FilePdf } from "./FilePdf";
import "./project-links.css";
import { LibraryFolders, linksLabel } from "./LibraryFolders";
import type { Row } from "./shared";

type Project = { id: string; title: string; linked: boolean };
type Entry = { path: string; name: string; dir: boolean };
type Preview = { path: string; url: string };

function FileTree({
  route,
  parent = "",
  select,
}: {
  route: string;
  parent?: string;
  select: (preview: Preview) => void;
}) {
  const [items, setItems] = useState<Entry[]>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    api(
      route + "?" + new URLSearchParams({ path: parent }),
      "GET",
      undefined,
      controller.signal,
    )
      .then((data) => setItems(data.items))
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [route, parent]);
  return (
    <div className="pl-tree">
      {error ? (
        <p role="alert">{error}</p>
      ) : !items ? (
        <p>{tr("Loading…", "正在读取…")}</p>
      ) : !items.length ? (
        <p>{tr("Empty folder", "空文件夹")}</p>
      ) : (
        items.map((item) => {
          const open = expanded.includes(item.path);
          const Icon = item.dir ? (open ? FolderOpen : Folder) : File;
          return (
            <React.Fragment key={item.path}>
              <button
                className="pl-entry"
                title={item.path}
                aria-expanded={item.dir ? open : undefined}
                onClick={() => {
                  if (item.dir)
                    setExpanded((old) =>
                      open
                        ? old.filter((x) => x !== item.path)
                        : [...old, item.path],
                    );
                  else
                    select({
                      path: item.path,
                      url:
                        "/api/v1/" +
                        route +
                        "?" +
                        new URLSearchParams({ path: item.path, file: "true" }),
                    });
                }}
              >
                {item.dir ? (
                  <ChevronRight size={12} />
                ) : (
                  <span className="pl-indent" />
                )}
                <Icon size={14} />
                <span className="pl-label">{item.name}</span>
              </button>
              {item.dir && open && (
                <FileTree parent={item.path} route={route} select={select} />
              )}
            </React.Fragment>
          );
        })
      )}
    </div>
  );
}

function FilePreview({ file }: { file: Preview }) {
  const surface = useFileSurface(file.path);
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const pdf = isPdfFile(file.path);
  const image = isImageFile(file.path) || /\.svg$/i.test(file.path);
  useEffect(() => {
    if (pdf || image) return;
    const controller = new AbortController();
    async function read() {
      const response = await fetch(file.url, { signal: controller.signal });
      if (!response.ok)
        throw new Error(
          (await response.json()).detail ||
            tr("File unavailable", "文件不可用"),
        );
      if (Number(response.headers.get("content-length")) > 4 * 1024 * 1024)
        throw new Error(
          tr(
            "Open large files in the original project.",
            "请在原项目中打开大文件。",
          ),
        );
      const content = await response.text();
      if (content.includes("\0"))
        throw new Error(
          tr(
            "Open this file in the original project.",
            "请在原项目中打开此文件。",
          ),
        );
      setText(content);
    }
    read().catch((err) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [file, pdf, image]);
  return (
    <div className="pl-preview" {...surface}>
      {error ? (
        <p role="alert">{error}</p>
      ) : pdf ? (
        <FilePdf url={file.url} title={file.path} />
      ) : image ? (
        <FileImage
          key={file.url}
          url={file.url}
          name={file.path}
          onError={() => setError(tr("Image unavailable", "图片不可用"))}
        />
      ) : text === undefined ? (
        <p>{tr("Loading…", "正在读取…")}</p>
      ) : (
        <pre>{text}</pre>
      )}
    </div>
  );
}

export function ProjectLinks({
  kind,
  owner,
  navigate,
  onChanged,
}: {
  navigate: (item: Row) => void;
  onChanged: () => void;
  kind: "research" | "writing" | "exploration";
  owner: string;
}) {
  const route = "writing/links/" + kind + "/" + owner;
  const title = linksLabel();
  const description =
    kind === "exploration"
      ? tr("Link library folders", "关联文献目录")
      : kind === "writing"
        ? tr(
            "Link library folders and research projects",
            "关联文献目录和研究课题",
          )
        : tr("Link library folders and manuscripts", "关联文献目录和写作项目");
  const [folders, setFolders] = useState(true);
  const otherLabel =
    kind === "writing"
      ? tr("Link research", "关联课题")
      : tr("Link manuscripts", "关联写作");
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [show, setShow] = useState(false);
  const [projects, setProjects] = useState<Project[]>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const floating = useFloatingWindow(dialog, title, close, show);
  useEffect(() => {
    if (!show) return;
    const modal = dialog.current!;
    const reposition = () => {
      const rect = trigger.current!.getBoundingClientRect();
      modal.style.setProperty(
        "--pl-right",
        Math.max(
          8,
          Math.min(window.innerWidth - rect.right, window.innerWidth - 392),
        ) + "px",
      );
      modal.style.setProperty(
        "--pl-top",
        Math.max(8, Math.min(rect.bottom + 5, window.innerHeight - 320)) + "px",
      );
    };
    reposition();
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("resize", reposition);
    };
  }, [show]);
  useEffect(() => {
    if (!show || folders || kind === "exploration" || projects) return;
    const controller = new AbortController();
    setError("");
    api(route, "GET", undefined, controller.signal)
      .then((data) => setProjects(data.items))
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [route, show, kind, folders, projects]);
  async function toggle(row: Project) {
    setSaving(true);
    setError("");
    try {
      const data = await api(route, "PUT", {
        target: row.id,
        linked: !row.linked,
      });
      setProjects(data.items);
      onChanged();
      setExpanded((old) =>
        row.linked ? old.filter((id) => id !== row.id) : [...old, row.id],
      );
      setFilter("");
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }
  function dismiss() {
    setShow(false);
    setProjects(undefined);
    setFolders(true);
    setPreview(undefined);
    setFilter("");
    setExpanded([]);
  }
  function close() {
    if (preview) setPreview(undefined);
    else dismiss();
  }
  const items = (projects || []).filter((row) =>
    row.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
  );
  return (
    <>
      <button
        className="pl-trigger"
        title={description}
        ref={trigger}
        aria-description={description}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={show && !floating.minimized}
        onClick={() => { floating.restore(); setShow(true); }}
      >
        <Link2 size={15} />
      </button>
      {show &&
        createPortal(
          <dialog
            {...floating.frame}
            open
            className={"pl-popover" + (preview ? " pl-wide" : "")}
            aria-label={title}
          >
            <div className="pl-content">
              <div className="pl-header" {...floating.handle}>
                {preview && (
                  <button aria-label={tr("Back", "返回")} onClick={close}>
                    <ArrowLeft size={16} />
                  </button>
                )}
                <strong className="pl-label" title={preview?.path}>
                  {preview?.path || title}
                </strong>
                {preview && <small>{tr("Read only", "只读")}</small>}
                {floating.button}
                <button
                  aria-label={tr("Close", "关闭")}
                  title={tr("Close", "关闭")}
                  onClick={dismiss}
                >
                  <X size={16} />
                </button>
              </div>
              {!preview && kind !== "exploration" && (
                <div className="pl-tabs">
                  <button
                    aria-pressed={!folders}
                    title={otherLabel}
                    onClick={() => setFolders(false)}
                  >
                    {kind === "writing"
                      ? tr("Research projects", "课题研究")
                      : tr("Writing", "写作项目")}
                  </button>
                  <button
                    aria-pressed={folders}
                    title={tr("Link library folders", "关联文献目录")}
                    onClick={() => setFolders(true)}
                  >
                    {tr("Library folders", "文献目录")}
                  </button>
                </div>
              )}
              {folders && (
                <LibraryFolders {...{ owner, navigate, onChanged, dismiss }} />
              )}
              {!folders && (
                <div className="pl-browser" hidden={!!preview}>
                  <label className="pl-search">
                    <Search size={14} />
                    <input
                      autoFocus
                      type="search"
                      placeholder={tr("Search projects", "查找项目")}
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                  </label>
                  {error && <p role="alert">{error}</p>}
                  <div className="pl-list">
                    {!projects && !error && (
                      <p>{tr("Loading…", "正在读取…")}</p>
                    )}
                    {projects && !items.length && (
                      <p>
                        {filter
                          ? tr("No matching projects", "没有匹配的项目")
                          : kind === "writing"
                            ? tr(
                                "Create a research project first.",
                                "请先在研究模块创建课题。",
                              )
                            : tr(
                                "Create a manuscript first.",
                                "请先在写作模块创建项目。",
                              )}
                      </p>
                    )}
                    {[true, false].map((linked) => {
                      const rows = items.filter((row) => row.linked === linked);
                      return (
                        !!rows.length && (
                          <section key={String(linked)}>
                            <h4>
                              {linked
                                ? tr("Linked", "已关联")
                                : tr("Available", "可关联")}{" "}
                              <span>{rows.length}</span>
                            </h4>
                            {rows.map((row) => {
                              const open = linked && expanded.includes(row.id);
                              const action = linked
                                ? tr("Unlink", "取消关联")
                                : tr("Link", "关联");
                              return (
                                <React.Fragment key={row.id}>
                                  <div className="pl-row" data-linked={linked}>
                                    <button
                                      className="pl-name"
                                      title={
                                        (linked
                                          ? tr("Browse files", "浏览文件")
                                          : tr("Link project", "关联项目")) +
                                        " · " +
                                        row.title
                                      }
                                      aria-expanded={linked ? open : undefined}
                                      disabled={!linked && saving}
                                      onClick={() =>
                                        linked
                                          ? setExpanded((old) =>
                                              open
                                                ? old.filter(
                                                    (id) => id !== row.id,
                                                  )
                                                : [...old, row.id],
                                            )
                                          : toggle(row)
                                      }
                                    >
                                      {linked && <ChevronRight size={14} />}
                                      {open ? (
                                        <FolderOpen size={15} />
                                      ) : (
                                        <Folder size={15} />
                                      )}
                                      <span className="pl-label">
                                        {row.title}
                                      </span>
                                    </button>
                                    {linked && (
                                      <button
                                        className="pl-jump"
                                        title={
                                          tr("Open project", "打开项目") +
                                          " · " +
                                          row.title
                                        }
                                        aria-label={
                                          tr("Open project", "打开项目") +
                                          " · " +
                                          row.title
                                        }
                                        onClick={() => {
                                          dismiss();
                                          navigate({
                                            id: row.id,
                                            kind:
                                              kind === "writing"
                                                ? "project"
                                                : "manuscript",
                                          });
                                        }}
                                      >
                                        <ArrowUpRight size={15} />
                                      </button>
                                    )}
                                    <button
                                      className="pl-action"
                                      disabled={saving}
                                      title={action}
                                      aria-label={action + " · " + row.title}
                                      onClick={() => toggle(row)}
                                    >
                                      {linked ? (
                                        <Unlink size={13} />
                                      ) : (
                                        <Plus size={14} />
                                      )}
                                      {action}
                                    </button>
                                  </div>
                                  {open && (
                                    <FileTree
                                      route={route + "/" + row.id}
                                      select={setPreview}
                                    />
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </section>
                        )
                      );
                    })}
                  </div>
                  <small className="pl-foot">
                    {tr(
                      "Both assistants can read linked files within their permissions.",
                      "关联后，双方 AI 可按文件权限读取对方的文件。",
                    )}
                  </small>
                </div>
              )}
              {preview && <FilePreview file={preview} />}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  );
}
