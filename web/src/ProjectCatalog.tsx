import { folderIndex } from "./folderIndex";
import { copyAction, copyReferenceActions } from "./MenuOptions";
import { WorkTitle } from "./ChatText";
import { shareActions } from "./FileShare";
import { treeLevel } from "./treeLevel";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  Folder,
  FolderOpen,
  Layers,
  Plus,
  Search,
  X,
} from "lucide-react";
import { api, Modal, type Row } from "./shared";
import { AttachmentList } from "./AttachmentList";
import { projectPaperKey } from "./readerPosition";
import { t } from "./locale";
import { tr } from "./writingUtils";
import { useDesk, useResourceList, useTreePaths } from "./workspaceUI";
import { folderName, viewName } from "./catalogNames";
import { CatalogTable, useColumns } from "./CatalogTable";
import { CitationPopover } from "./CitationPopover";
import { Nearby, NearbyTitle, atButton } from "./Nearby";
import { useFolderDrag } from "./folderDrag";
import {
  hasWorkDrag,
  readWorkDrag,
  writeWorkDrag,
  type WorkTransfer,
} from "./workTransfer";
import "./project-catalog.css";

const endpoint = (name: string, body?: object) =>
  api("literature/" + name, "POST", body);
type Branch = {
  library: string;
  owner: string;
  roots: string[];
  views: Row[];
  nodes: Row[];
  concepts: Row[];
};

export function useProjectCatalog(
  owner: string,
  revision: string,
  refresh: () => void,
  onError: (s: string) => void,
) {
  const [data, setData] = useState<Branch>();
  const [tick, bump] = useState(0);
  const [inspect, highlight] = useState<string[]>([]);
  const [dialog, showAction] = useState<any>();
  const attached = data?.owner === owner ? data : undefined;
  const nodes = attached?.nodes || [];
  const name = folderName;
  const index = folderIndex(nodes);
  const find = (id: string) => index.byId.get(id);
  useEffect(() => {
    if (!owner) return;
    let alive = true;
    api("literature/project-folders?owner=" + encodeURIComponent(owner))
      .then((r) => {
        if (alive) setData(r);
      })
      .catch((e) => {
        if (alive) onError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [owner, revision, tick]);
  const changed = () => {
    bump((x) => x + 1);
    refresh();
  };
  const act = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (e) {
      onError(e.message);
    }
  };
  async function batch(
    n: Row,
    operations: object[],
    selected_ids: string[] = [],
  ) {
    const frozen = await endpoint("batches", {
      catalog_query: {
        library_id: attached.library,
        view: n.view,
        node: n.id,
        recursive: true,
      },
      selected_ids,
    });
    const res = await endpoint("batches/" + frozen.id + "/apply", {
      operations,
    });
    changed();
    if (res.skipped?.length)
      throw new Error(
        res.skipped[0].reason ||
          tr("Some changes could not be applied.", "部分更改未能完成。"),
      );
    return res;
  }
  async function transfer(items: WorkTransfer, target: string, mode: string) {
    if (!find(target) || items.library !== attached.library) return;
    if (items.source.node === target) return;
    await endpoint("transfers", {
      library_id: items.library,
      source: items.source,
      target,
      mode,
      works: items.works,
    });
    changed();
  }
  return {
    owner,
    attached,
    nodes,
    index,
    find,
    name,
    changed,
    tick,
    revision,
    act,
    batch,
    transfer,
    inspect,
    highlight,
    dialog,
    showAction,
  };
}
type Catalog = ReturnType<typeof useProjectCatalog>;
type Open = (item: Row) => void;

export function ProjectFolders({
  catalog: c,
  current,
  open,
  side,
  empty,
}: {
  catalog: Catalog;
  current: string;
  open: Open;
  side?: Open;
  empty?: React.ReactNode;
}) {
  const ui = useDesk();
  const [fold, collapse] = useTreePaths(ui.key + ":project-folders:" + c.owner);
  const [over, hover] = useState("");
  const [members, mark] = useState<string[]>([]);
  const toggle = (id: string) =>
    collapse((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const { nodes, attached, inspect, index } = c;
  const views = attached?.views || [];
  useEffect(() => {
    let alive = true;
    mark([]);
    if (inspect.length && attached)
      Promise.all(
        views.map((v) =>
          endpoint("folder-memberships", {
            library_id: attached.library,
            view: v.id,
            works: inspect,
          }),
        ),
      )
        .then((rs) => {
          if (alive)
            mark(
              rs.flatMap((r) =>
                Object.keys(r.counts).filter(
                  (id) => r.counts[id] === inspect.length,
                ),
              ),
            );
        })
        .catch(() => {});
    return () => {
      alive = false;
    };
  }, [attached, inspect]);
  const drag = useFolderDrag(nodes, ({ source, target, placement }) => {
    if (!target || target.view !== source.view) return;
    const parent = placement === "inside" ? target.id : target.parent;
    if (!parent) return;
    c.act(async () => {
      await c.batch({ ...source, id: null }, [
        {
          op: "reparent",
          node: source.id,
          rev: source.rev,
          parent,
          target_rev: target.rev,
          ...(placement !== "inside" && { [placement]: target.id }),
        },
      ]);
      collapse((prev) => {
        const next = new Set(prev);
        next.delete(parent);
        return next;
      });
    });
  });
  const hoverId = drag.landing?.placement === "inside" ? drag.landing.id : over;
  useEffect(() => {
    if (!hoverId || !fold.has(hoverId)) return;
    const timer = window.setTimeout(() => {
      collapse((prev) => {
        const next = new Set(prev);
        next.delete(hoverId);
        return next;
      });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [hoverId, fold]);
  function rows(view: string, parent: string | null, depth: number) {
    return index.children(parent)
      .filter((n) => n.view === view)
      .map((n) => {
        const branch = index.children(n.id).length > 0,
          expanded = !fold.has(n.id);
        const root = attached.roots.includes(n.id);
        function drop(e: React.DragEvent) {
          if (drag.handle(e, n, true) || !hasWorkDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = e.metaKey ? "move" : "copy";
          if (e.type !== "drop") {
            hover(n.id);
            return;
          }
          const payload = readWorkDrag(e.dataTransfer, attached.library);
          hover("");
          c.highlight([]);
          if (payload)
            c.act(() => c.transfer(payload, n.id, e.metaKey ? "move" : "copy"));
        }
        return (
          <React.Fragment key={n.id}>
            <div
              className="pc-folder"
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={current === n.id}
              aria-expanded={branch ? expanded : undefined}
              {...treeLevel(depth)}
              data-node={n.id}
              title={c.name(n)}
              data-drop={
                over === n.id
                  ? "inside"
                  : drag.landing?.id === n.id
                    ? drag.landing.placement
                    : undefined
              }
              data-member={members.includes(n.id) || undefined}
              draggable={!!parent}
              onDragStart={(e) => drag.start(e, n, c.name(n))}
              onDragEnd={drag.end}
              onDragOver={drop}
              onDrop={drop}
              onDragLeave={(e) => {
                drag.leave(e, n.id);
                if (!e.currentTarget.contains(e.relatedTarget as Node))
                  hover((old) => (old === n.id ? "" : old));
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const anchor = atButton(e.currentTarget);
                const action = (label: string, kind: string) => ({
                  label,
                  run: () =>
                    c.showAction({
                      kind,
                      n,
                      anchor,
                      label,
                      after: () =>
                        collapse((prev) => {
                          const next = new Set(prev);
                          next.delete(n.id);
                          return next;
                        }),
                    }),
                });
                ui.setMenu({
                  origin: e.currentTarget,
                  x: e.clientX,
                  y: e.clientY,
                  actions: [
                    { label: t("打开"), navigation: true, run: () => open(n) },
                    ...(side
                      ? [{ label: t("在新窗口打开"), navigation: true, run: () => side(n) }]
                      : []),
                    action(t("从馆藏添加"), "add"),
                    copyAction(t("复制目录路径"), index.path(n.id).map(c.name).join(" / ")),
                    action(t("新建下级目录"), "create"),
                    action(t("重命名当前目录"), "rename"),
                    ...(parent ? [action(t("移动目录"), "reparent")] : []),
                    ...(root
                      ? [
                          action(
                            tr("Unlink from project", "解除项目关联"),
                            "unlink",
                          ),
                        ]
                      : []),
                    action(t("删除目录"), "delete"),
                  ],
                });
              }}
            >
              {branch ? (
                <button
                  title={expanded ? t("收起") : t("展开")}
                  onClick={() => toggle(n.id)}
                >
                  <Arrow open={expanded} />
                </button>
              ) : (
                <i />
              )}
              <button
                onClick={() => open(n)}
                onDoubleClick={() => branch && toggle(n.id)}
              >
                {branch && expanded ? <FolderOpen /> : <Folder />}
                <span translate="no">{c.name(n)}</span>
                <small>{n.count}</small>
              </button>
            </div>
            {branch && expanded && rows(view, n.id, depth + 1)}
          </React.Fragment>
        );
      });
  }
  return (
    <section
      className="pc-folders"
      aria-label={tr("Linked literature", "关联文献")}
    >
      {attached &&
        (!views.length ? (
          empty ?? (
            <p className="pc-empty">
              {tr("Use the link next to the project name to add library folders.", "点击项目名旁的链条，关联文献目录。")}
            </p>
          )
        ) : (
          <div role="tree">
            {views.map((view) => (
              <React.Fragment key={view.id}>
                <div
                  className="pc-scheme"
                  data-tree-depth="0"
                  role="treeitem"
                  aria-level={1}
                  aria-expanded={!fold.has(view.id)}
                >
                  <button
                    title={viewName(view)}
                    onClick={() => toggle(view.id)}
                  >
                    <Arrow open={!fold.has(view.id)} />
                    <Layers />
                    <span translate="no">{viewName(view)}</span>
                  </button>
                </div>
                {!fold.has(view.id) && rows(view.id, null, 1)}
              </React.Fragment>
            ))}
          </div>
        ))}
    </section>
  );
}
function Arrow({ open }: { open: boolean }) {
  return open ? <ChevronDown /> : <ChevronRight />;
}

export function CatalogAction({ catalog: c }: { catalog: Catalog }) {
  const d = c.dialog;
  if (!d || !c.find(d.n.id)) return null;
  return <CatalogForm key={d.kind + d.n.id} catalog={c} />;
}

function CatalogForm({ catalog: c }: { catalog: Catalog }) {
  const { n, kind, anchor, label, items, after, choices, save } = c.dialog;
  const [text, edit] = useState(kind === "rename" ? c.name(n) : "");
  const [target, choose] = useState("");
  const [matches, list] = useState<Row[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  function path(row: Row) {
    const parts: Row[] = [];
    for (let r = row; r && !parts.includes(r); r = c.find(r.parent))
      parts.unshift(r);
    return parts;
  }
  const descendants = c.nodes
    .filter((r) => path(r).some((p) => p.id === n.id))
    .map((row) => row.id);
  const close = () => c.showAction(null);
  const adding = kind === "add",
    moving = ["copy", "move", "reparent"].includes(kind);
  const naming = ["create", "rename"].includes(kind);
  useEffect(() => {
    if (!adding) return;
    const request = new AbortController();
    const timer = setTimeout(
      () =>
        api(
          "literature/query",
          "POST",
          { table: true, q: text, limit: 50 },
          request.signal,
        )
          .then((r) => list(r.items))
          .catch((e) => {
            if (!request.signal.aborted) fail(e.message);
          }),
      145,
    );
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [adding, text]);
  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    wait(true);
    fail("");
    try {
      if (adding)
        await c.transfer(
          {
            library: c.attached.library,
            source: { view: "", node: "", recursive: false },
            works: selected,
          },
          n.id,
          "copy",
        );
      else if (choices) await save(target);
      else if (kind === "unlink") {
        await endpoint("project-folders", {
          owner: c.owner,
          library: c.attached.library,
          node: n.id,
          view: n.view,
          linked: false,
        });
        c.changed();
      } else if (kind === "remove") {
        await c.batch(
          n,
          items.works.map((work) => ({ op: "remove", node: n.id, work })),
          items.works,
        );
      } else if (kind === "delete") {
        await c.batch(n, [
          { op: "delete", node: n.id, rev: n.rev, subtree: descendants },
        ]);
      } else if (kind === "reparent") {
        await c.batch(n, [
          {
            op: kind,
            node: n.id,
            rev: n.rev,
            parent: target,
            target_rev: c.find(target)?.rev,
          },
        ]);
      } else if (moving) await c.transfer(items, target, kind);
      else
        await c.batch(n, [
          {
            op: kind,
            ref: "new",
            node: n.id,
            parent: n.id,
            title: text.trim(),
            kind: "manual",
            rev: n.rev,
          },
        ]);
      after?.();
      close();
    } catch (e) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <Nearby floating anchor={anchor} label={label} close={close} className="pc-fly">
      <form onSubmit={submit}>
        <NearbyTitle><strong>{label}</strong></NearbyTitle>
        {kind === "delete" ? (
          <p>
            {t(
              "删除「{name}」及其子目录？馆藏文献、PDF 和稿件中的引用均会保留。",
              { name: c.name(n) },
            )}
          </p>
        ) : kind === "unlink" ? (
          <p>
            {c.name(n)} ·{" "}
            {tr(
              "The folder and its papers will stay in the library.",
              "目录与文献将保留在馆藏中。",
            )}
          </p>
        ) : kind === "remove" ? (
          <p>
            {c.name(n)} · {items.works.length}{" "}
            {tr("papers. Library copies will stay.", "篇文献，保留馆藏原件。")}
          </p>
        ) : null}
        {(naming || adding) && (
          <input
            data-initial-focus
            value={text}
            placeholder={
              adding
                ? tr("Search library", "搜索馆藏")
                : tr("Folder name", "目录名称")
            }
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => edit(e.target.value)}
          />
        )}
        {adding && (
          <div className="pc-results">
            {matches.map((r) => (
              <label key={r.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(r.id)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...selected, r.id]
                        : selected.filter((i) => i !== r.id),
                    )
                  }
                />
                <span><WorkTitle text={r.title} /></span>
              </label>
            ))}
          </div>
        )}
        {moving && (
          <select
            data-initial-focus
            value={target}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">
              {tr("Choose a linked folder", "选择关联目录")}
            </option>
            {c.attached.views
              .filter((v) => kind !== "reparent" || v.id === n.view)
              .map((v) => (
                <optgroup key={v.id} label={viewName(v)}>
                  {c.nodes
                    .filter(
                      (r) =>
                        r.view === v.id &&
                        r.id !== n.id &&
                        (kind !== "reparent" || !descendants.includes(r.id)),
                    )
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {path(r).map(c.name).join(" / ")}
                      </option>
                    ))}
                </optgroup>
              ))}
          </select>
        )}
        {choices && (
          <select
            data-initial-focus
            value={target}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">{tr("Choose an attachment", "选择附件")}</option>
            {choices.map((a) => (
              <option key={a.id} value={a.id}>
                {a.filename}
              </option>
            ))}
          </select>
        )}
        {error && <div role="alert">{error}</div>}
        <footer>
          <button type="button" onClick={close}>
            {t("取消")}
          </button>
          <button
            className="primary"
            disabled={
              busy ||
              (naming && !text.trim()) ||
              (adding && !selected.length) ||
              ((moving || choices) && !target)
            }
          >
            {t("确定")}
            {adding && selected.length ? " · " + selected.length : ""}
          </button>
        </footer>
      </form>
    </Nearby>
  );
}

type TableProps = {
  readerSlot?: string;
  catalog: Catalog;
  id: string;
  open: Open;
  side: Open;
  navigate: Open;
  close?: () => void;
  cite?: Open;
  ask: (clip: any) => void;
};

export function ProjectTable(props: TableProps) {
  const { catalog: c, id, close } = props;
  const n = c.find(id);
  if (!n)
    return (
      <div className="pc-table">
        <header>
          <span>
            {!c.attached
              ? t("加载中…")
              : tr("This folder is no longer linked.", "此目录已解除关联。")}
          </span>
          {close && (
            <button data-close-pane title={t("关闭此窗格")} onClick={close}>
              <X />
            </button>
          )}
        </header>
      </div>
    );
  return <FolderTable key={id} {...props} n={n} />;
}
function FolderTable({
  catalog: c,
  readerSlot,
  n,
  open,
  side,
  navigate,
  ask,
  close,
  cite,
}: TableProps & { n: Row }) {
  const { library } = c.attached;
  const columns = useColumns("linked-project", ["journal"]);
  const [input, type] = useState(""),
    [q, search] = useState(""),
    [sort, order] = useState("title"),
    [offset, page] = useState(0);
  const [list, show] = useState<Row>(),
    [error, fail] = useState("");
  const [manager, setManager] = useState<Row>();
  function manageAttachments(w: Row) {
    return c.act(async () => {
      const resolved = await endpoint("resolve", { work: w.id, node: n.id });
      setManager({ ...resolved, title: w.title });
    });
  }
  const anchor = useRef<ReturnType<typeof atButton>>(null);
  const table = useRef<HTMLDivElement>(null);
  const source = { view: n.view, node: n.id, recursive: true };
  const key = JSON.stringify({
    library_id: library,
    ...source,
    q,
    table: true,
    sort,
    search_in: "all",
    filter: {},
    descending: columns.pref.descending,
    offset,
    limit: 60,
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      search(input);
      page(0);
    }, 160);
    return () => clearTimeout(timer);
  }, [input]);
  useEffect(() => {
    const req = new AbortController();
    fail("");
    api("literature/query", "POST", JSON.parse(key), req.signal)
      .then((r) => {
        if (req.signal.aborted) return;
        if (offset && offset >= r.matched) {
          page(Math.max(0, offset - 60));
          return;
        }
        show({ ...r, key });
      })
      .catch((e) => {
        if (!req.signal.aborted) fail(e.message);
      });
    return () => req.abort();
  }, [key, c.tick, c.revision]);
  useEffect(() => {
    const grid = table.current?.querySelector(".work-table");
    if (grid) grid.scrollTop = 0;
  }, [key]);
  const data = list?.key === key ? list : null;
  const payload = (works: string[]) => ({ library, source, works });
  const action = (kind: string, label: string, extra = {}) =>
    c.showAction({
      kind,
      n,
      label,
      anchor: anchor.current || atButton(table.current),
      ...extra,
    });
  async function original(id: string, pdf: boolean, label: string) {
    const origin = anchor.current;
    const r = await endpoint("resolve", { work: id, node: n.id });
    const choices = r.choices.filter(
      (a) => a.readable && (!pdf || /\.pdf$/i.test(a.filename)),
    );
    if (!choices.length) throw new Error(t("没有可用的 PDF 原件"));
    const save = (asset: string) =>
      pdf
        ? endpoint("assets/" + asset + "/save-pdf")
        : endpoint("assets/" + asset + "/reveal", {});
    const chosen =
      choices.find((a) => a.id === r.asset?.id) ||
      (choices.length === 1 && choices[0]);
    if (chosen) await save(chosen.id);
    else
      action("asset", label, {
        choices,
        save,
        anchor: origin || atButton(table.current),
      });
  }
  const select = useResourceList({
    scope: "linked:" + c.owner + ":" + n.id,
    local: true,
    rows: data?.items || [],
    allKey: key,
    order: data?.result_ids,
    open,
    onWorkDrag: (transfer, works) => {
      writeWorkDrag(transfer, payload(works));
      c.highlight(works);
    },
    actions: (w, selected) => {
      const works = selected.map((r) => r.id);
      const items = payload(works);
      const entry = (kind: string, label: string) => ({
        label,
        run: () => action(kind, label, { items }),
      });
      const reveal = t("在文件夹中显示"),
        save = t("将 PDF 另存为…");
      return [
        { label: t("在新窗口打开"), navigation: true, run: () => side(w) },
        {
          label: t("在总馆藏中打开"),
          run: () => navigate({ kind: "library-entry", id: w.id }),
        },
        { label: t("管理附件"), divider: true, run: () => manageAttachments(w) },
        {
          label: t("在文件夹中显示"),
          run: () => c.act(() => original(w.id, false, reveal)),
        },
        ...(w.assets?.some((a) => a.readable && /\.pdf$/i.test(a.filename))
          ? [
              {
                label: save,
                run: () => c.act(() => original(w.id, true, save)),
              },
            ]
          : []),
        ...(works.length > 1 || w.assets?.some((a) => a.readable)
          ? shareActions(works.map((id) => ({ kind: "work", id, node: n.id })))
          : []),
        ...(cite
          ? [{ label: tr("Insert citation", "插入引用"), run: () => cite(w) }]
          : []),
        {
          label: t("发送到 AI 对话"), divider: true,
          run: () => ask({ libraryWorks: works, sourceNode: n.id }),
        },
        ...copyReferenceActions(selected),
        {
          label: "BibTeX",
          preview: (anchor, close) => (
            <CitationPopover ids={works} anchor={anchor} close={close} />
          ),
        },
        { ...entry("copy", t("复制到…")), divider: true },
        entry("move", t("移动到…")),
        { ...entry("remove", t("从此目录移除")), divider: true },
      ];
    },
  });
  const ids = select.state.ids;
  useEffect(() => {
    const keyDown = (e: KeyboardEvent) => {
      if (
        !e.repeat &&
        e.key === "Meta" &&
        ids.length &&
        table.current?.contains(document.activeElement)
      )
        c.highlight(ids);
    };
    const end = () => c.highlight([]);
    const keyUp = (e: KeyboardEvent) => {
      if (e.key === "Meta") end();
    };
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", end);
    };
  }, [ids]);
  return (
    <div
      className="pc-table"
      ref={table}
      onDragEnd={() => c.highlight([])}
      onContextMenuCapture={(e) => {
        anchor.current = atButton(
          (e.target as HTMLElement).closest("[data-work]") || e.currentTarget,
        );
      }}
      onKeyDownCapture={(e) => {
        if (e.key === "ContextMenu" || e.key === "F10")
          anchor.current = atButton(e.target as HTMLElement);
      }}
    >
      <header>
        <FolderOpen />
        <strong title={c.name(n)}>{c.name(n)}</strong>
        <div className="pc-search">
          <Search />
          <input
            type="search"
            value={input}
            placeholder={tr("Search in folder", "搜索此目录")}
            onChange={(e) => type(e.target.value)}
          />
        </div>
        <button
          title={t("从馆藏添加")}
          onClick={(e) =>
            action("add", t("从馆藏添加"), {
              anchor: atButton(e.currentTarget),
            })
          }
        >
          <Plus />
        </button>
        {close && (
          <button title={t("关闭此窗格")} onClick={close} data-close-pane>
            <X />
          </button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      <CatalogTable
        manageAttachments={manageAttachments}
        rows={data?.items || []}
        select={select}
        columnSettings={columns}
        sort={sort}
        sortStatus={{}}
        density="compact"
        loading={!data && !error}
        stale={false}
        sortBy={(k) => {
          columns.change({
            descending: k === sort ? !columns.pref.descending : k === "year",
          });
          order(k);
          page(0);
        }}
        empty={data && <p>{tr("No papers in this view", "此范围没有文献")}</p>}
      />
      {manager && <Modal title={t("管理附件")} close={() => setManager(undefined)}>
        <AttachmentList key={manager.work} work={manager.work} title={manager.title}
          files={manager.choices} version={manager.asset?.version || ""}
          changed={async () => {
            c.changed();
            const next = await endpoint("resolve", { work: manager.work, node: n.id });
            setManager(prev => prev?.work === manager.work ? { ...prev, ...next } : prev);
          }}
          open={asset => {
            if (!asset.readable) {
              fail(t("原件缺失"));
              return;
            }
            if (readerSlot) {
              const key = projectPaperKey(library, c.owner, readerSlot, manager.work);
              localStorage.setItem(key + ":asset", asset.id);
            }
            setManager(undefined);
            open({ id: manager.work, title: manager.title, asset });
          }} />
      </Modal>}
      <footer>
        <span>
          {data?.matched || 0}{" "}
          {tr(data?.matched === 1 ? "match" : "matches", "项匹配")}
        </span>
        {data?.matched > 60 && (
          <>
            <button
              disabled={!offset}
              title={t("上一页")}
              onClick={() => page(offset - 60)}
            >
              <ChevronLeft />
            </button>
            {offset + 1}–{offset + data.items.length} / {data.matched}
            <button
              disabled={!data.next}
              title={t("下一页")}
              onClick={() => page(data.next)}
            >
              <ChevronRight />
            </button>
          </>
        )}
      </footer>
    </div>
  );
}
