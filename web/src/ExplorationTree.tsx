import { canStartDrag } from "./primaryDrag";
import { useSourceSelection } from "./useSourceSelection";
import { downloadProjectFile, shareFile } from "./FileShare";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Paperclip,
  FileText,
  BookOpen,
  Check,
  HelpCircle,
  Image as ImageIcon,
  Undo2,
  Search,
  Download,
} from "lucide-react";
import { type Row, api, asBase64 } from "./shared";
import { t } from "./locale";
import { Icon, tr } from "./ExplorationCommon";
import { info } from "./ExplorationReader";
import { ProjectFolders } from "./ProjectCatalog";
import { ProjectSections } from "./ProjectSidebar";
import { ProjectFileTree, ExplorerRow } from "./WorkspaceExplorer";
import { treeDragImage } from "./treeDrag";

export const itemMime = "application/x-atlas-exploration-item";
const ATTACH = "@attachments/",
  LINKED = "@sources/";
export function sourcePath(src: Row) {
  return src.file && !src.local ? ATTACH : LINKED;
}
const leaf = (n: string) => n.slice(n.lastIndexOf("/") + 1);
function ownership(view: Row, visible: boolean) {
  const sources: Row[] = view.sources.filter((s) => !s.local);
  const attached = sources.filter((s) => s.file),
    linked = sources.filter((s) => !s.file);
  if (!visible || !attached.length) return { groups: [], linked };
  const index = new Map(attached.map((a) => [a.id, a]));
  const used = new Set<string>();
  const groups: { id: string; name: string; items: Row[] }[] = [];
  for (const note of view.notes) {
    const items = (note.attachment_ids || [])
      .map((id) => index.get(id))
      .filter(Boolean);
    if (!items.length) continue;
    items.forEach((s) => used.add(s.id));
    groups.push({ id: note.id, name: note.name, items });
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));
  const rest = attached.filter((a) => !used.has(a.id));
  if (rest.length)
    groups.push({ id: "@unassigned", name: t("未关联笔记"), items: rest });
  return { groups, linked };
}

export function ExplorationTree({
  projectControls,
  storage,
  view,
  base,
  renameRoot,
  layout,
  state,
  selected,
  select,
  openItem,
  openFolder,
  show,
  popup,
  act,
  selectedPath,
  fileEdit,
  editFile,
  beginFile,
  fileAction,
  activeNote,
  reload,
  catalog,
  catalogId,
  extras,
  narrow,
}: any) {
  const [width, resize] = useState(layout.width || 224);
  const [multiple, multi] = useState<string[]>([]);
  const showAttachments = layout.showAttachments === true;
  const sourceOpen: Record<string, boolean> = layout.sourceOpen ?? {};
  const setOpen = (key: string, open: boolean) =>
    state({ sourceOpen: { ...sourceOpen, [key]: open } });
  const showing = useRef(showAttachments);
  const sidebar = useRef<HTMLElement>(null);
  const { groups, linked } = useMemo(
    () => ownership(view, showAttachments),
    [view, showAttachments],
  );
  const items = useMemo(
    () =>
      new Map<string, Row>([
        ...view.notes.map((n) => [n.name, n]),
        ...view.localFiles.map((n) => [n.file, n]),
      ] as [string, Row][]),
    [view],
  );
  const itemPaths = useMemo(() => Array.from(items.keys()), [items]);
  const title = view.title;
  const path = selectedPath.replace(/\/$/, "");
  const selection =
    multiple.length > 1 && multiple[0] === path ? multiple : path ? [path] : [];
  useEffect(() => {
    const reveal = showAttachments && !showing.current;
    showing.current = showAttachments;
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      const heading = sidebar.current?.querySelector<HTMLElement>(
        '[data-kind="attachments"]',
      );
      heading?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [showAttachments]);
  const selectedNote = view.notes.find((n) => n.id === selected);
  const focused = selectedNote?.id || activeNote;
  const selectedAttachment = view.sources.find(
    (s) => s.id === selected && s.file && !s.local,
  );
  const ownedBy = groups.find((g) => g.items.some((s) => s.id === selected));
  // Follow the current note until the user explicitly opens or closes a group.
  // Keep those choices even while the attachment section is hidden.
  const isOpen = (key: string) =>
    sourceOpen[key] ?? (key === ATTACH || key === LINKED ||
      key === "@unassigned" || key === focused || key === ownedBy?.id);
  const visibleSources = new Set<string>();
  if (isOpen(ATTACH)) {
    for (const group of groups) {
      if (isOpen(group.id)) group.items.forEach(s => visibleSources.add(s.id));
    }
  }
  if (isOpen(LINKED)) linked.forEach(s => visibleSources.add(s.id));
  const rows = useSourceSelection([...visibleSources], selected, select);
  function source(s: Row, depth: number) {
    return (
      <ExplorerRow
        key={s.id}
        className="ex-row"
        label={s.title}
        icon={s.format === "image" ? ImageIcon : BookOpen}
        data-path={s.id}
        title={[s.title, info(s)].filter(Boolean).join("\n")}
        depth={depth}
        aria-selected={rows.ids.includes(s.id)}
        draggable
        onDragStart={(e) => {
          rows.pick(s.id);
          e.dataTransfer.setData(itemMime, s.id);
          treeDragImage(e, s.title);
        }}
        onClick={(e) => rows.pick(s.id, e)}
        onDoubleClick={() => openItem(s)}
        onContextMenu={(e) => {
          const ids = rows.context(s.id);
          show("sourceMenu", s, e, "", ids);
        }}
        onKeyDown={(e) => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault();
            e.stopPropagation();
            show("sourceMenu", s, e, "", rows.context(s.id));
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            openItem(s, e.ctrlKey || e.metaKey);
          }
          if (rows.ids.length < 2 && (e.key === "Delete" || (e.metaKey && e.key === "Backspace"))) {
            e.preventDefault();
            e.stopPropagation();
            popup(s.file ? "trashAttachment" : "detachSource", s);
          }
        }}
      />
    );
  }
  function heading(key: string, name: string, children: React.ReactNode) {
    const expanded = isOpen(key);
    const toggle = () => setOpen(key, !expanded);
    return (
      <>
        <ExplorerRow
          className="ex-tree-root"
          data-kind={key === ATTACH ? "attachments" : "linked"}
          label={name}
          depth={0}
          icon={key === ATTACH ? Paperclip : BookOpen}
          expanded={expanded}
          toggle={toggle}
          onClick={() => select(key)}
          onDoubleClick={toggle}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              toggle();
            }
          }}
        />
        {expanded && children}
      </>
    );
  }
  const reveal = (name: string) =>
    act(() => api(base + "/reveal", "PUT", { name }));
  const native = layout.fold
    .filter((k) => k === "@root" || view.folders.includes(k.slice(0, -1)))
    .map((k) => (k === "@root" ? "" : k.slice(0, -1)));
  const files = (
    <div className="ex-files">
      <ProjectFileTree
        kind="ex"
        root={view.path}
        title={title}
        renameRoot={renameRoot}
        files={itemPaths}
        dirs={view.folders}
        stamps={view.stamps}
        selected={selection}
        select={(paths) => {
          multi(paths);
          const n = paths[0];
          select(n ? items.get(n)?.id || n + "/" : "@root");
        }}
        current={view.notes.find((n) => n.id === layout.current)?.name}
        collapsed={native}
        fold={(paths) => {
          const fold = paths.map((k) => (k ? k + "/" : "@root"));
          if (fold.join("\n") !== layout.fold.join("\n")) state({ fold });
        }}
        create={(dir, where) =>
          beginFile(dir ? "folder" : "file", where ? where + "/" : "")
        }
        edit={
          fileEdit
            ? {
                kind: fileEdit.kind,
                where: fileEdit.parent.replace(/\/$/, ""),
                name: "",
              }
            : undefined
        }
        endEdit={() => editFile(null)}
        save={async (dir, name) => {
          await fileAction({ op: dir ? "folder" : "file", name });
        }}
        execute={async (p) => {
          multi([]);
          await fileAction(
            p.action === "restore"
              ? { op: "restore", slot: p.batch }
              : { op: "tree", ...p },
          );
        }}
        open={(path, side) => openItem(items.get(path), side)}
        share={(paths) => shareFile(paths.map(path => ({
          kind: "exploration", id: view.id, path,
        })))}
        download={(path) => act(() => downloadProjectFile({ kind: "exploration", id: view.id, path }))}
        reveal={reveal}
        openRoot={() =>
          act(() => api(base + "/reveal", "PUT", { open_folder: true }))
        }
        refresh={() => act(reload)}
        upload={(files, dir) =>
          act(async () => {
            for (const f of files) {
              if (f.size > 60 * 1024 ** 2)
                throw new Error(tr("File exceeds 60 MB", "文件超过 60 MB"));
              await fileAction({
                op: "import_file",
                name: (dir ? dir + "/" : "") + f.name,
                data: await asBase64(f),
              });
            }
          })
        }
        drag={(dt, n) => {
          if (items.has(n)) dt.setData(itemMime, items.get(n)!.id);
        }}
        trash={view.trash.map((r) => ({
          id: r.slot,
          time: r.time,
          paths: r.paths || [r.title || r.name],
        }))}
        more={[
          {
            label: showAttachments
              ? tr("Hide attachments", "隐藏附件")
              : tr("Show attachments", "显示附件"),
            run: () => state({ showAttachments: !showAttachments }),
          },
        ]}
        pathOverride={selectedAttachment?.file}
        revealOverride={
          selectedAttachment
            ? () =>
                act(() =>
                  api(base + "/reveal", "PUT", {
                    source: selectedAttachment.id,
                  }),
                )
            : undefined
        }
        fileActions={(n, origin) =>
          items.get(n)?.refs
            ? [
                {
                  label: t("笔记操作…"),
                  run: () =>
                    show("actions", items.get(n), { currentTarget: origin }),
                },
              ]
            : []
        }
        badge={(n) => {
          const item = items.get(n);
          if (!item) return;
          const count = showAttachments && item.attachment_ids?.length;
          if (!count && item.status !== "read" && item.status !== "question") return;
          return (
            <>
              {!!count && (
                <small
                  className="ex-attachment-count"
                  title={tr("Attachments", "附件")}
                >
                  <Paperclip />
                  {count}
                </small>
              )}
              {item.status === "read" ? (
                <Check />
              ) : item.status === "question" ? (
                <HelpCircle />
              ) : null}
            </>
          );
        }}
        footer={
          <div className="ex-foot">
            <Icon
              title={tr("Search notes", "搜索笔记")}
              onClick={() => popup("find")}
            >
              <Search />
            </Icon>
            <Icon
              title={tr("Link source", "关联资料")}
              onClick={() => popup("source")}
            >
              <BookOpen />
            </Icon>
            {view.trash.length > 0 && (
              <Icon
                title={
                  tr("Undo delete", "撤销删除") +
                  " · " +
                  (view.trash[0].title || view.trash[0].name)
                }
                onClick={() =>
                  act(() =>
                    fileAction({ op: "restore", slot: view.trash[0].slot }),
                  )
                }
              >
                <Undo2 />
              </Icon>
            )}
            <span className="ex-spacer" />
            <a
              className="ex-icon"
              title={tr("Export project", "导出项目")}
              href={"/api/v1/" + base + "/export"}
            >
              <Download />
            </a>
          </div>
        }
      >
        {showAttachments &&
          heading(
            ATTACH,
            tr("Attachments", "附件"),
            !groups.length ? (
              <div className="ex-empty-attachments" role="status">
                {tr("No attachments", "暂无附件")}
              </div>
            ) : (
              groups.map((g) => {
                const expanded = isOpen(g.id);
                const toggle = () => setOpen(g.id, !expanded);
                const duplicate = groups.some(
                  (h) => h !== g && leaf(g.name) === leaf(h.name),
                );
                return (
                  <React.Fragment key={g.id}>
                    <ExplorerRow
                      label={duplicate ? g.name : leaf(g.name)}
                      title={g.name}
                      depth={1}
                      icon={g.id === "@unassigned" ? Paperclip : FileText}
                      className="ex-attachment-group"
                      expanded={expanded}
                      toggle={toggle}
                      onClick={(e) => {
                        if (g.id === "@unassigned") {
                          if (e.detail < 2) toggle();
                          return;
                        }
                        select(g.id);
                        if (!expanded) toggle();
                      }}
                      onDoubleClick={() => {
                        if (g.id !== "@unassigned") openItem(items.get(g.name));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          if (g.id !== "@unassigned")
                            openItem(items.get(g.name));
                          else toggle();
                        }
                      }}
                    >
                      <small>{g.items.length}</small>
                    </ExplorerRow>
                    {expanded && g.items.map((s) => source(s, 2))}
                  </React.Fragment>
                );
              })
            ),
          )}
        {linked.length > 0 &&
          heading(
            LINKED,
            tr("Linked sources", "关联资料"),
            linked.map((s) => source(s, 1)),
          )}
        {extras}
      </ProjectFileTree>
    </div>
  );
  const clamp = (x: number) => Math.min(520, Math.max(160, Math.round(x)));
  const commit = (x: number) => {
    resize(clamp(x));
    state({ width: clamp(x) });
  };
  return (
    <aside
      ref={sidebar}
      className="ex-sidebar"
      style={narrow ? {} : { flexBasis: width, maxWidth: "48%" }}
    >
      <div className="rs-local-project">{projectControls}</div>
      <ProjectSections
        storageKey={storage + ":sections"}
        hasPapers={!!catalog.attached?.views.length}
        files={files}
      >
        <ProjectFolders
          catalog={catalog}
          current={catalogId}
          open={(n) => openFolder(n)}
          side={(n) => openFolder(n, true)}
        />
      </ProjectSections>
      {!narrow && (
        <div
          role="separator"
          className="ex-rail-handle"
          aria-label={t("调整目录宽度")}
          aria-orientation="vertical"
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={160}
          aria-valuemax={520}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              commit(width + (e.key === "ArrowLeft" ? -16 : 16));
            }
          }}
          onDoubleClick={() => commit(224)}
          onPointerDown={(e) => {
            if (canStartDrag(e)) {
              e.preventDefault();
              if (e.nativeEvent.isTrusted) e.currentTarget.setPointerCapture(e.pointerId);
            }
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              resize(
                clamp(
                  e.clientX -
                    e.currentTarget.parentElement.getBoundingClientRect().left,
                ),
              );
          }}
          onPointerUp={(e) => {
            if (!e.nativeEvent.isTrusted && canStartDrag(e))
              commit(clamp(e.clientX - e.currentTarget.parentElement.getBoundingClientRect().left));
          }}
          onLostPointerCapture={(e) => { if (e.nativeEvent.isTrusted) commit(width); }}
        />
      )}
    </aside>
  );
}
