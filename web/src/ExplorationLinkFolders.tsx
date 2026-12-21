import React, { useEffect, useState } from "react";
import { FolderTree } from "./PermissionRecordPicker";
import { folderName, viewName } from "./catalogNames";
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  Library,
} from "lucide-react";
import { treeLevel } from "./treeLevel";
import { api, type Row } from "./shared";
import { currentLanguage } from "./locale";

const label = (en: string, zh: string) =>
  currentLanguage() === "zh" ? zh : en;
type Choose = (owner: string, path: string, title: string) => void;

function Catalog({ path, choose }: { path: string; choose: Choose }) {
  const [scheme, select] = useState("");
  const [tree, setTree] = useState<Row>();
  const [error, report] = useState("");
  useEffect(() => {
    let live = true;
    report("");
    api(
      "literature/views" +
        (scheme ? "?view=" + encodeURIComponent(scheme) : ""),
    )
      .then((result) => {
        if (live) setTree(result);
      })
      .catch((e) => {
        if (live) report(e.message);
      });
    return () => {
      live = false;
    };
  }, [scheme]);
  const nodes: Row[] =
    !scheme || scheme === tree?.view ? tree?.nodes || [] : [];
  const heading = label("Classification", "分类标准");
  return (
    <>
      <select
        aria-label={heading}
        title={heading}
        value={scheme || tree?.view || ""}
        onChange={(e) => {
          select(e.target.value);
          choose("", "", "");
        }}
      >
        {tree?.views?.map((v: Row) => (
          <option key={v.id} value={v.id} translate="no">
            {viewName(v)}
          </option>
        ))}
      </select>
      <div className="ex-folder-list">
        <button
          className="ex-link-root"
          aria-pressed={!path}
          onClick={() => choose("", "", "")}
        >
          <Library size={15} />
          {label("All works", "全部馆藏")}
        </button>
        {error && <small role="alert">{error}</small>}
        <FolderTree
          key={scheme}
          nodes={nodes}
          recursive
          selected={path}
          choose={(id) =>
            choose("", id, folderName(nodes.find((n) => n.id === id)))
          }
        />
      </div>
    </>
  );
}

export function browseFiles(kind: string, owner: string, path: string) {
  return api(
    "exploration/find?" +
      new URLSearchParams({ kind, owner, path, browse: "true" }),
  ) as Promise<Row[]>;
}
function Projects({
  kind,
  owner,
  path,
  choose,
  depth = 0,
  project = "",
  folder = "",
}: {
  kind: string;
  owner: string;
  path: string;
  choose: Choose;
  depth?: number;
  project?: string;
  folder?: string;
}) {
  const [open, expand] = useState<Set<string>>(new Set());
  const [rows, set] = useState<Row[]>([]);
  const [error, report] = useState("");
  useEffect(() => {
    let live = true;
    browseFiles(kind, project, folder)
      .then((data) => {
        if (live) set(data.filter((r) => !project || r.dir));
      })
      .catch((e) => {
        if (live) report(e.message);
      });
    return () => {
      live = false;
    };
  }, [kind, project, folder]);
  return (
    <>
      {error && <small role="alert">{error}</small>}
      {rows.map((r) => {
        const id = project || r.id,
          name = r.name || r.title,
          key = r.path || id;
        const expanded = open.has(key);
        const toggle = (value: boolean) =>
          expand((old) => {
            const next = new Set(old);
            if (value) next.add(key);
            else next.delete(key);
            return next;
          });
        return (
          <React.Fragment key={key}>
            <div
              className="permission-branch"
              data-active={owner === id && path === (r.path || "")}
              {...treeLevel(depth)}
            >
              <button
                className="permission-disclosure"
                aria-label={
                  (expanded
                    ? label("Collapse", "收起")
                    : label("Expand", "展开")) +
                  " " +
                  name
                }
                aria-expanded={expanded}
                onClick={() => toggle(!expanded)}
              >
                {expanded ? <ChevronDown /> : <ChevronRight />}
              </button>
              <button
                className="permission-folder"
                title={r.path || name}
                onClick={() => {
                  toggle(true);
                  choose(id, r.path || "", r.path || name);
                }}
              >
                {expanded ? <FolderOpen /> : <Folder />}
                <span translate="no">{name}</span>
              </button>
            </div>
            {expanded && (
              <Projects
                {...{ kind, owner, path, choose }}
                depth={depth + 1}
                project={id}
                folder={r.path || ""}
              />
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}
function LocalFolders({
  view,
  path,
  choose,
}: {
  view: Row;
  path: string;
  choose: Choose;
}) {
  const names = new Set<string>(view.folders);
  if (view.sources.some((s) => s.file && !s.local)) names.add("attachments");
  const nodes = Array.from(names)
    .sort()
    .map((id) => ({
      id,
      parent: id.slice(0, id.lastIndexOf("/") + 1).slice(0, -1) || null,
      data: {
        title:
          id === "attachments" && !view.folders.includes(id)
            ? label("Attachments", "附件")
            : id.split("/").pop(),
      },
    }));
  return (
    <div className="ex-folder-list">
      <button
        className="ex-link-root"
        aria-pressed={!path}
        onClick={() => choose("", "", "")}
      >
        <FolderOpen size={15} />
        {view.title}
      </button>
      <FolderTree
        nodes={nodes}
        selected={path}
        recursive
        choose={(id) =>
          choose("", id, folderName(nodes.find((n) => n.id === id)))
        }
      />
    </div>
  );
}
export function LinkFolders({
  view,
  kind,
  owner,
  path,
  choose,
}: {
  view: Row;
  kind: string;
  owner: string;
  path: string;
  choose: Choose;
}) {
  return (
    <aside className="ex-link-folders">
      {kind === "local" ? (
        <LocalFolders view={view} path={path} choose={choose} />
      ) : kind === "work" ? (
        <Catalog path={path} choose={choose} />
      ) : (
        <div className="ex-folder-list">
          {kind === "notes" && (
            <button
              className="ex-link-root"
              aria-pressed={!owner}
              onClick={() => choose("", "", "")}
            >
              <Library size={15} />
              {label("All notes", "全部笔记")}
            </button>
          )}
          <Projects key={kind} {...{ kind, owner, path, choose }} />
        </div>
      )}
    </aside>
  );
}
