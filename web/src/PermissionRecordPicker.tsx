import { WorkTitle } from "./ChatText";
import { treeLevel } from "./treeLevel";
import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
} from "lucide-react";
import { folderName, viewName } from "./catalogNames";
import { FolderNameHint } from "./FolderNameHint";
import { t } from "./locale";
import { api, Busy, ErrorLine, L, type Row, useLoad } from "./shared";

const OTHER_RECORDS = ":record-types";
const ALL_WORKS = ":all-works";
const PAGE_SIZE = 20;

export type PermissionDirectory = {
  initialView: string;
  schemes: Row[];
  counts: Record<string, number>;
  recursive: boolean;
};
type Selection = { selected: string; choose: (id: string) => void };

export function FolderTree({
  nodes,
  recursive,
  selected,
  choose,
}: {
  nodes: Row[];
  recursive: boolean;
} & Selection) {
  const [expanded, expand] = useState<Record<string, boolean>>({});
  const children = new Map<string | null, Row[]>();
  for (const node of nodes) {
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  function branch(parent: string | null, depth: number) {
    return (
      <ul className="permission-branches">
        {children.get(parent)?.map((node) => {
          const name = folderName(node);
          const nested = children.has(node.id);
          const open = !!expanded[node.id];
          return (
            <li key={node.id}>
              <div
                className="permission-branch"
                data-active={selected === node.id}
                {...treeLevel(depth)}
              >
                {nested ? (
                  <button
                    type="button"
                    className="permission-disclosure"
                    aria-expanded={open}
                    aria-label={t(open ? "收起 {name}" : "展开 {name}", {
                      name,
                    })}
                    onClick={() => expand({ ...expanded, [node.id]: !open })}
                  >
                    {open ? <ChevronDown /> : <ChevronRight />}
                  </button>
                ) : (
                  <span className="permission-disclosure" />
                )}
                <button
                  type="button"
                  className="permission-folder"
                  aria-label={name}
                  aria-pressed={node.id === selected}
                  onClick={() => {
                    if (nested && !open)
                      expand({ ...expanded, [node.id]: true });
                    choose(node.id);
                  }}
                >
                  {open || node.id === selected ? <FolderOpen /> : <Folder />}
                  <span data-folder-label translate="no">{name}</span>
                  <small aria-hidden="true">
                    {recursive ? node.count : node.direct_count}
                  </small>
                </button>
              </div>
              {nested && open && branch(node.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }
  return <>{branch(null, 0)}<FolderNameHint /></>;
}

function FolderMembers({
  scheme,
  library,
  folder,
  recursive,
  selected,
  choose,
}: {
  scheme: string;
  library?: string;
  folder: string;
  recursive: boolean;
} & Selection) {
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState("");
  const query = filter.trim();
  const [page, error] = useLoad(async () => {
    if (scheme === OTHER_RECORDS) {
      const params = new URLSearchParams({
        kind: folder,
        q: query,
        offset: String(offset),
        limit: String(PAGE_SIZE + 1),
      });
      const rows = await api("ai-permissions/resources?" + params);
      return {
        items: rows.slice(0, PAGE_SIZE),
        offset,
        query,
        next: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
      };
    }
    const result = await api("literature/query", "POST", {
      view: scheme,
      library_id: library,
      node: folder === ALL_WORKS ? null : folder,
      recursive,
      sort: "title",
      q: query,
      table: true,
      limit: PAGE_SIZE,
      offset,
    });
    return {
      items: result.items,
      next: result.next,
      offset: result.offset,
      query,
    };
  }, [scheme, library, folder, recursive, offset, query]);
  function turnPage(next: number) {
    choose("");
    setOffset(next);
  }
  const ready = !error && page?.offset === offset && page.query === query;
  const filterLabel = t("筛选此目录中的条目");
  return (
    <>
      <input
        type="search"
        className="permission-filter"
        aria-label={filterLabel}
        placeholder={filterLabel}
        value={filter}
        onChange={(event) => {
          choose("");
          setOffset(0);
          setFilter(event.target.value);
        }}
      />
      <div
        className="permission-scroll"
        key={offset}
        aria-busy={!ready && !error}
      >
        {error ? (
          <ErrorLine text={error} />
        ) : !ready ? (
          <Busy />
        ) : (
          <>
            {page.items.length ? (
              page.items.map((row: Row) => {
                const detail = [row.author_labels?.[0], row.year]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <button
                    type="button"
                    key={row.id}
                    className="permission-member"
                    aria-pressed={row.id === selected}
                    aria-label={row.title}
                    title={[row.title, detail].filter(Boolean).join("\n")}
                    onClick={() => choose(row.id)}
                  >
                    <span><WorkTitle text={row.title} /></span>
                    {detail && <small>{detail}</small>}
                  </button>
                );
              })
            ) : (
              <p className="permission-hint">
                {t(query ? "没有匹配的资料" : "暂无条目")}
              </p>
            )}
          </>
        )}
      </div>
      {ready && (offset > 0 || page.next != null) && (
        <div className="permission-pages">
          <button
            type="button"
            disabled={!offset}
            aria-label={t("上一页")}
            onClick={() => turnPage(Math.max(0, offset - PAGE_SIZE))}
          >
            <ChevronLeft />
          </button>
          <span>
            {offset + 1}–{offset + page.items.length}
          </span>
          <button
            type="button"
            disabled={page.next == null}
            aria-label={t("下一页")}
            onClick={() => turnPage(page.next)}
          >
            <ChevronRight />
          </button>
        </div>
      )}
    </>
  );
}

export function PermissionRecordPicker({
  initialView,
  schemes,
  counts,
  recursive,
  selected,
  choose,
}: PermissionDirectory & Selection) {
  const [scheme, setScheme] = useState(() => schemes.some(view => view.id === initialView)
    ? initialView : schemes[0]?.id || "");
  const [folder, setFolder] = useState("");
  const [available, setAvailable] = useState(schemes);
  const other = scheme === OTHER_RECORDS;
  const [tree, treeError] = useLoad(
    () =>
      other
        ? Promise.resolve(null)
        : api("literature/views" + (scheme ? "?view=" + encodeURIComponent(scheme) : "")),
    [scheme],
  );
  // Other workspaces do not have an open library tree. Let Atlas resolve
  // the default scheme and remember its siblings while browsing other records.
  const current = !scheme || tree?.view === scheme ? tree : null;
  useEffect(() => {
    if (current?.views) setAvailable(current.views);
  }, [current]);
  const view = scheme || current?.view || "";
  const kinds = Object.keys(counts)
    .filter((key) => key !== "work" && counts[key] > 0)
    .sort((a, b) => L(a).localeCompare(L(b)));
  const node = current?.nodes.find((n: Row) => n.id === folder);
  const title = folder === ALL_WORKS ? t("全部文献")
    : other && folder ? L(folder) : node && folderName(node);
  function openFolder(next: string) {
    if (next !== folder) {
      choose("");
      setFolder(next);
    }
  }
  return (
    <>
      <label className="permission-row">
        <span>{t("分类标准")}</span>
        <select
          aria-label={t("分类标准")}
          value={view}
          onChange={(event) => {
            choose("");
            setFolder("");
            setScheme(event.target.value);
          }}
        >
          {!(current?.views || available).length && <option value="">{t("暂无分类标准")}</option>}
          {(current?.views || available).map((view: Row) => (
            <option key={view.id} value={view.id} translate="no">
              {viewName(view)}
            </option>
          ))}
          {kinds.length > 0 && (
            <optgroup label={t("其他资料")}>
              <option value={OTHER_RECORDS}>{t("按资料类型浏览")}</option>
            </optgroup>
          )}
        </select>
      </label>
      <div className="permission-browser">
        <section
          className="permission-pane"
          aria-label={t(other ? "资料类型" : "目录")}
        >
          <h4>{t(other ? "资料类型" : "目录")}</h4>
          <div className="permission-scroll">
            {other ? (
              kinds.map((kind) => (
                <button
                  type="button"
                  key={kind}
                  className="permission-folder"
                  aria-pressed={kind === folder}
                  aria-label={L(kind)}
                  onClick={() => openFolder(kind)}
                >
                  <Folder />
                  <span>{L(kind)}</span>
                  <small aria-hidden="true">{counts[kind]}</small>
                </button>
              ))
            ) : treeError ? (
              <ErrorLine text={treeError} />
            ) : !current ? (
              <Busy />
            ) : !current.views.length ? (
              <button type="button" className="permission-folder" aria-pressed={folder === ALL_WORKS}
                onClick={() => openFolder(ALL_WORKS)}><FolderOpen /><span>{t("全部文献")}</span></button>
            ) : current.nodes.length ? (
              <FolderTree
                key={scheme}
                nodes={current.nodes}
                recursive={recursive}
                selected={folder}
                choose={openFolder}
              />
            ) : (
              <p className="permission-hint">{t("暂无目录")}</p>
            )}
          </div>
        </section>
        <section className="permission-pane" aria-label={t("目录中的条目")}>
          <h4 title={title}>{title || t("目录中的条目")}</h4>
          {title ? (
            <FolderMembers
              key={scheme + "/" + folder}
              scheme={view}
              library={current?.id}
              folder={folder}
              recursive={recursive}
              selected={selected}
              choose={choose}
            />
          ) : (
            <p className="permission-hint">
              {t(other ? "选择资料类型以查看条目。" : "选择目录以查看条目。")}
            </p>
          )}
        </section>
      </div>
    </>
  );
}
