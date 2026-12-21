import { useFloatingWindow } from "./FloatingWindow";
import { treeLevel } from "./treeLevel";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Unlink,
  X,
} from "lucide-react";
import { api, type Row } from "./shared";
import { folderName, viewName } from "./catalogNames";
import { tr } from "./writingUtils";
import "./project-links.css";
import "./library-folders.css";

type Props = {
  owner?: string;
  initialView?: string;
  initialNode?: string;
  navigate: (r: Row) => void;
  onChanged: () => void;
  dismiss: () => void;
};
const route = "literature/project-folders";
const foldersLabel = () => tr("Library folders", "文献目录");
export const linksLabel = () => tr("Project links", "项目关联");

export function LibraryFolders({
  owner,
  initialView,
  initialNode,
  navigate,
  onChanged,
  dismiss,
}: Props) {
  const [data, D] = useState<Row>(),
    [project, P] = useState(owner || ""),
    [scheme, V] = useState(initialView || ""),
    [node, N] = useState(initialNode || ""),
    [schemeName, S] = useState(""),
    [path, F] = useState(""),
    [create, C] = useState(false),
    [closed, H] = useState<string[]>([]),
    [error, E] = useState(""),
    [busy, B] = useState(false);
  const treeBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!data || !node || !treeBox.current) return;
    const box = treeBox.current;
    const entry = box.querySelector<HTMLElement>('[data-active="true"]');
    if (entry)
      box.scrollTop +=
        entry.getBoundingClientRect().top -
        box.getBoundingClientRect().top -
        box.clientHeight / 2 +
        entry.offsetHeight / 2;
  }, [data]);
  const label = folderName;
  const nodes: Row[] = data?.nodes || [],
    projects: Row[] = data?.projects || [],
    views: Row[] = data?.views || [];
  const projectItem = projects.find((p) => p.id === project);
  const linked = nodes.filter((n) => projectItem?.nodes.includes(n.id));
  const selected = nodes.find((n) => n.id === node && n.view === scheme);
  const inverse = selected
    ? projects.filter((p) => p.nodes.includes(node))
    : [];
  const newScheme = scheme === "__new__";
  function breadcrumb(n: Row) {
    const parts: string[] = [],
      seen = new Set();
    for (
      let r = n;
      r && !seen.has(r.id);
      r = nodes.find((a) => a.id === r.parent)
    ) {
      parts.unshift(label(r));
      seen.add(r.id);
    }
    return [viewName(views.find((v) => v.id === n.view)), ...parts].join(" / ");
  }
  useEffect(() => {
    const controller = new AbortController();
    api(route, "GET", undefined, controller.signal)
      .then((d) => {
        const item =
          d.projects.find((p) => p.id === owner) ||
          d.projects.find((p) => p.nodes.includes(initialNode)) ||
          d.projects[0];
        const first =
          d.nodes.find((n) => n.id === initialNode) ||
          (!initialView && d.nodes.find((n) => item?.nodes.includes(n.id)));
        D(d);
        P(owner || item?.id || "");
        V(first?.view || initialView || d.views[0]?.id || "__new__");
        N(first?.id || "");
      })
      .catch((e) => {
        if (!controller.signal.aborted) E(e.message);
      });
    return () => controller.abort();
  }, [owner, initialView, initialNode]);
  async function change(linked: boolean, target?: Row, who = project) {
    if (busy) return;
    B(true);
    E("");
    try {
      const createPath = linked && (create || newScheme);
      const result = await api(route, "POST", {
        library: data.library,
        owner: who,
        linked,
        view: target?.view || scheme,
        node: target?.id || node || null,
        folders: createPath ? path.split("/").map((x) => x.trim()) : [],
        new_view: createPath && newScheme ? schemeName.trim() : undefined,
      });
      onChanged();
      const fresh = await api(route);
      D(fresh);
      P(who);
      if (linked) {
        N(result.node);
        V(result.view);
        H([]);
        F("");
        S("");
        C(false);
      }
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  function jump(item: Row) {
    dismiss();
    navigate(item);
  }
  function tree(parent: string, level = 0) {
    return nodes
      .filter((n) => n.view === scheme && (n.parent || "") === parent)
      .map((n) => {
        const children = nodes.some((ch) => ch.parent === n.id),
          expanded = !closed.includes(n.id);
        const Icon = expanded && children ? FolderOpen : Folder;
        return (
          <React.Fragment key={n.id}>
            <div
              className="lf-folder"
              data-active={node === n.id}
              {...treeLevel(level)}
            >
              {children ? (
                <button
                  aria-expanded={expanded}
                  title={
                    expanded ? tr("Collapse", "收起") : tr("Expand", "展开")
                  }
                  onClick={() =>
                    H(
                      expanded
                        ? [...closed, n.id]
                        : closed.filter((x) => x !== n.id),
                    )
                  }
                >
                  <ChevronRight size={12} />
                </button>
              ) : (
                <i />
              )}
              <button
                aria-pressed={n.id === node}
                title={breadcrumb(n)}
                onClick={() => N(n.id)}
              >
                <Icon size={14} />
                <span translate="no">{label(n)}</span>
                {projectItem?.nodes.includes(n.id) && <Check size={13} />}
              </button>
            </div>
            {children && expanded && tree(n.id, level + 1)}
          </React.Fragment>
        );
      });
  }
  const valid =
    create || newScheme
      ? path.split("/").every((x) => !!x.trim()) &&
        (!newScheme || schemeName.trim())
      : selected && !projectItem?.nodes.includes(node);
  function linkRow(r: Row, isProject = false) {
    const title = isProject ? r.title : breadcrumb(r);
    const open = tr("Open", "打开") + " · " + title;
    const unlink = tr("Unlink", "取消关联") + " · " + title;
    return (
      <div className="lf-link" key={r.id}>
        <button
          title={open}
          aria-label={open}
          onClick={() =>
            jump(
              isProject
                ? r
                : { id: r.id, view: r.view, kind: "library-folder" },
            )
          }
        >
          {isProject ? (
            <small>
              {r.kind === "course"
                ? tr("Explore", "探索")
                : r.kind === "project"
                  ? tr("Research", "研究")
                  : tr("Writing", "写作")}
            </small>
          ) : (
            <FolderOpen size={14} />
          )}
          <span>{title}</span>
          <ArrowUpRight size={14} />
        </button>
        <button
          title={unlink}
          aria-label={unlink}
          disabled={busy}
          onClick={() =>
            change(false, isProject ? selected : r, isProject ? r.id : project)
          }
        >
          <Unlink size={13} />
        </button>
      </div>
    );
  }
  return (
    <div className="lf-content">
      {error && <p role="alert">{error}</p>}
      {!data ? (
        !error && <small>{tr("Loading…", "正在读取…")}</small>
      ) : !projects.length ? (
        <p>
          {tr(
            "Create a research or writing project to link folders.",
            "创建课题或稿件后即可关联目录。",
          )}
        </p>
      ) : (
        <>
          {!owner && (
            <>
              {inverse.length > 0 && (
                <div className="lf-linked">
                  <small>{label(selected)}</small>
                  {inverse.map((r) => linkRow(r, true))}
                </div>
              )}
              <select
                title={linksLabel()}
                aria-label={linksLabel()}
                value={project}
                disabled={busy}
                onChange={(e) => P(e.target.value)}
              >
                {["project", "manuscript", "course"].map((k) => (
                  <optgroup
                    key={k}
                    label={
                      k === "course"
                        ? tr("Explore", "探索")
                        : k === "project"
                          ? tr("Research", "课题研究")
                          : tr("Writing", "写作")
                    }
                  >
                    {projects
                      .filter((p) => p.kind === k)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </>
          )}
          {linked.length > 0 && (
            <div className="lf-linked">
              <small>{tr("Linked folders", "已关联目录")}</small>
              {linked.map((n) => linkRow(n))}
            </div>
          )}
          <small>
            {projectItem?.kind === "course"
              ? tr(
                  "Only linked folders appear in this exploration. Unlinking keeps notes and sources.",
                  "探索中仅显示已关联的文献目录。解除关联会保留笔记和资料。",
                )
              : projectItem?.kind === "manuscript"
                ? tr(
                    "Citations are saved to all linked folders. Unlinking keeps the papers.",
                    "引用会同步到所有关联目录。解除关联会保留文献。",
                  )
                : tr(
                    "Papers added to this project go to all linked folders. Unlinking keeps the papers.",
                    "新增课题文献会同步到所有关联目录。解除关联会保留文献。",
                  )}
          </small>
          <select
            aria-label={tr("Classification", "分类标准")}
            title={tr(
              "Choose or create a classification",
              "选择或新建分类标准",
            )}
            value={scheme}
            disabled={busy}
            onChange={(e) => {
              V(e.target.value);
              N("");
              C(false);
              F("");
              S("");
            }}
          >
            {views.map((v) => (
              <option key={v.id} value={v.id} translate="no">
                {viewName(v)}
              </option>
            ))}
            <option value="__new__">
              {tr("+ New classification…", "＋ 新建分类标准…")}
            </option>
          </select>
          {newScheme ? (
            <input
              autoFocus
              value={schemeName}
              maxLength={200}
              placeholder={tr("Classification name", "分类标准名称")}
              onChange={(e) => S(e.target.value)}
            />
          ) : (
            <div ref={treeBox} className="lf-tree" aria-label={foldersLabel()}>
              <button
                className="lf-root"
                aria-pressed={!node}
                onClick={() => N("")}
              >
                {tr("Top level", "顶层目录")}
              </button>
              {tree("")}
            </div>
          )}
          {(create || newScheme) && (
            <label className="lf-path">
              <small title={selected ? breadcrumb(selected) : ""}>
                {selected
                  ? breadcrumb(selected)
                  : schemeName || tr("Top level", "顶层目录")}
              </small>
              <input
                autoFocus={!newScheme}
                placeholder={tr(
                  "Folder or path, e.g. Draft / Sources",
                  "目录名或多级路径，如 初稿 / 参考文献",
                )}
                value={path}
                onChange={(e) => F(e.target.value)}
              />
            </label>
          )}
          <div className="lf-actions">
            {!newScheme && (
              <button
                title={tr(
                  "Create under the selected folder",
                  "在所选位置创建目录",
                )}
                aria-pressed={create}
                onClick={() => {
                  C(!create);
                  F("");
                }}
              >
                <FolderPlus size={14} />
                {create ? tr("Cancel", "取消") : tr("New folder", "新建目录")}
              </button>
            )}
            <button
              disabled={!valid || busy || !projectItem}
              onClick={() => change(true)}
            >
              <Link2 size={14} />
              {newScheme || create
                ? tr("Create and link", "创建并关联")
                : projectItem?.nodes.includes(node)
                  ? tr("Linked", "已关联")
                  : tr("Link folder", "关联目录")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function LibraryFolderDialog(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const floating = useFloatingWindow(dialog, linksLabel(), props.dismiss);
  return createPortal(
    <dialog
      className="pl-popover lf-dialog"
      aria-label={linksLabel()}
      {...floating.frame}
      open
    >
      <div className="pl-content">
        <div className="pl-header" {...floating.handle}>
          <strong className="pl-label">{linksLabel()}</strong>
          {floating.button}
          <button
            aria-label={tr("Close", "关闭")}
            title={tr("Close", "关闭")}
            onClick={props.dismiss}
          >
            <X size={15} />
          </button>
        </div>
        <LibraryFolders {...props} />
      </div>
    </dialog>,
    document.body,
  );
}
