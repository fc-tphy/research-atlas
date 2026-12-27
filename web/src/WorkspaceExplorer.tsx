import { shareLabel } from "./FileShare";
import { ThemeSidebar } from "./appearance";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Ellipsis,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Search,
  X,
} from "lucide-react";
import type { RenameTitle } from "./NameEditor";
import { treeLevel } from "./treeLevel";
import { treeDragImage } from "./treeDrag";
import { navigateTree } from "./treeNavigation";
import { FolderNameHint, WorkingPath } from "./FolderNameHint";
import { t } from "./locale";
import { Nearby, NearbyTitle, atButton } from "./Nearby";
import { useDesk, type EntryAction } from "./workspaceUI";
import { Modal, Button } from "./shared";
import "./workspace-explorer.css";

export function explorerCommands(
  filter: () => void,
  refresh: () => void,
  collapse: () => void,
): EntryAction[] {
  return [
    { label: t("筛选目录"), run: filter },
    { label: t("刷新目录"), run: refresh },
    { label: t("全部折叠"), run: collapse },
  ];
}

// Keep the order, wording, shortcuts and pointer anchor independent of the storage adapter.
export function fileCommands(
  cmd: Partial<
    Record<
      | "open"
      | "side"
      | "share"
      | "download"
      | "chat"
      | "file"
      | "folder"
      | "upload"
      | "cut"
      | "copy"
      | "paste"
      | "moveTo"
      | "copyTo"
      | "rename"
      | "trash"
      | "path"
      | "relative"
      | "name"
      | "duplicate"
      | "reveal",
      () => void
    >
  >,
  count = 1,
  extra: EntryAction[] = [],
): EntryAction[] {
  const groups: ([keyof typeof cmd, string][] | "extra")[] = [
    [["open", "打开"], ["side", "在新窗口打开"]],
    [["chat", "发送到 AI 对话"], ["share", shareLabel(count)], ["download", "下载"]],
    [["file", "新建文件"], ["folder", "新建文件夹"], ["upload", "上传"]],
    [["cut", "剪切"], ["copy", "复制"], ["paste", "粘贴"], ["duplicate", "创建副本"], ["copyTo", "复制到…"], ["moveTo", "移动到…"]],
    [["name", "复制名称"], ["path", "复制路径"], ["relative", "复制相对路径"], ["reveal", "在文件夹中显示"]],
    "extra",
    [["rename", "重命名"], ["trash", "删除…"]],
  ];
  const actions: EntryAction[] = [];
  for (const group of groups) {
    let divider = actions.length > 0;
    if (group === "extra") {
      if (extra.length) actions.push({ ...extra[0], divider }, ...extra.slice(1));
      continue;
    }
    for (const [key, label] of group) {
      if (!cmd[key]) continue;
      actions.push({ label: t(label), navigation: key === "open" || key === "side", divider, run: cmd[key] });
      divider = false;
    }
  }
  return actions;
}
export type Destination = {
  anchor: ReturnType<typeof atButton>;
  paths: string[];
  operation: "move" | "copy";
  run: (where: string, refs: boolean) => void;
};
export function destinationAnchor(
  e: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>,
) {
  return atButton(
    e.currentTarget,
    "clientX" in e && (e.clientX || e.clientY) ? e : undefined,
  );
}
export function DestinationPicker({
  data,
  dirs,
  load,
  title,
  close,
  rewrite = false,
}: {
  data: Destination;
  dirs: string[];
  title: string;
  load?: (path: string) => Promise<string[]>;
  close: () => void;
  rewrite?: boolean;
}) {
  const [dest, choose] = useState(""),
    [refs, set] = useState(true),
    [extra, add] = useState<string[]>([]),
    [message, warn] = useState("");
  const names = [...new Set([...dirs, ...extra])]
    .filter((n) => n && !data.paths.some((p) => inside(p, n)))
    .sort((a, b) => a.localeCompare(b));
  const label = t(data.operation === "move" ? "移动到…" : "复制到…");
  return (
    <Nearby floating
      anchor={data.anchor}
      className="pc-fly workspace-destination"
      label={label}
      close={close}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          data.run(dest, refs);
          close();
        }}
      >
        <NearbyTitle><strong>{label}</strong></NearbyTitle>
        <small title={data.paths.join("\n")}>
          {data.paths.map(base).join(", ")}
        </small>
        <select
          aria-label={t("目标目录")}
          data-initial-focus
          value={dest}
          onChange={(e) => {
            const n = e.target.value;
            choose(n);
            warn("");
            if (n && load)
              load(n)
                .then((list) => add((old) => [...new Set([...old, ...list])]))
                .catch((err) => warn(err.message));
          }}
        >
          <option value="">{title} /</option>
          {names.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {rewrite && data.operation === "move" && (
          <label>
            <input
              type="checkbox"
              checked={refs}
              onChange={(e) => set(e.target.checked)}
            />
            {t("更新引用路径")}
          </label>
        )}
        {message && <small role="alert">{message}</small>}
        <footer>
          <button type="button" onClick={close}>
            {t("取消")}
          </button>
          <button
            type="submit"
            disabled={
              data.operation === "move" &&
              data.paths.every((n) => parent(n) === dest)
            }
          >
            {t(data.operation === "copy" ? "复制" : "移动")}
          </button>
        </footer>
      </form>
    </Nearby>
  );
}

type HeaderProps = {
  create: (folder: boolean) => void;
  disabled?: boolean;
  actions: EntryAction[];
};
export function ExplorerHeader({
  create,
  disabled,
  actions,
}: HeaderProps) {
  const desk = useDesk();
  const action = (
    title: string,
    icon: React.ReactNode,
    click: React.MouseEventHandler<HTMLButtonElement>,
    inactive = false,
  ) => (
    <button
      type="button"
      className="rs-icon ex-icon"
      aria-label={t(title)}
      title={t(title)}
      onClick={click}
      disabled={inactive}
    >
      {icon}
    </button>
  );
  return (
    <header className="rs-explorer-head workspace-explorer-head">
      <span className="rs-explorer-title">{t("文件")}</span>
      {action(
        "新建文件",
        <FilePlus2 size={14} />,
        () => create(false),
        disabled,
      )}
      {action(
        "新建文件夹",
        <FolderPlus size={14} />,
        () => create(true),
        disabled,
      )}
      {action("文件目录操作", <Ellipsis size={15} />, (e) => {
        const origin = e.currentTarget,
          box = origin.getBoundingClientRect();
        desk.setMenu({ origin, x: box.left, y: box.bottom, actions });
      })}
    </header>
  );
}

export function ExplorerFilter({
  query,
  filter,
  next,
  children,
}: {
  query: string | null;
  filter: (query: string | null) => void;
  next: () => void;
  children?: React.ReactNode;
}) {
  if (query === null) return null;
  return (
    <div className="rs-explorer-filter workspace-explorer-filter">
      <Search size={13} />
      <input
        autoFocus
        maxLength={512}
        value={query}
        aria-label={t("按名称或路径查找")}
        placeholder={t("按名称或路径查找")}
        onChange={(e) => filter(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            filter(null);
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            next();
          }
        }}
      />
      {children}
      <button
        type="button"
        className="rs-icon"
        title={t("关闭")}
        aria-label={t("关闭")}
        onClick={() => filter(null)}
      >
        <X size={13} />
      </button>
    </div>
  );
}

type RowProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  depth: number;
  expanded?: boolean;
  toggle?: () => void;
  icon?: typeof FileText;
};
export function ExplorerRow({
  label,
  depth,
  expanded,
  toggle,
  icon,
  children,
  className = "",
  onClick,
  onDoubleClick,
  ...props
}: RowProps) {
  const Glyph =
    icon ||
    (expanded !== undefined
      ? expanded
        ? FolderOpen
        : Folder
      : /\.(py|sage|cdb|wls?|mac|ipynb|js|ts|jl|cpp|f90|sh|json|r)$/i.test(
            label,
          )
        ? Code2
        : /\.(png|jpe?g|svg|gif|tiff?|webp|heic|avif)$/i.test(label)
          ? ImageIcon
          : FileText);
  return (
    <button
      type="button"
      role="treeitem"
      aria-label={label}
      aria-level={depth + 1}
      aria-expanded={expanded}
      {...props}
      {...treeLevel(depth, 6)}
      data-name-row
      data-tree-name
      className={"workspace-tree-row rs-tree-row " + className}
      onClick={(e) => {
        // A double-click selects once. Its second click must not undo a range or toggle.
        if (e.detail < 2) onClick?.(e);
      }}
      onDoubleClick={(e) => {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) onDoubleClick?.(e);
      }}
    >
      {expanded !== undefined ? (
        <span
          className="rs-disclosure"
          data-disclosure
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            if (e.detail < 2) toggle?.();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      ) : (
        <span className="rs-indent" />
      )}
      <Glyph size={15} />
      <span data-folder-label translate="no">
        {label}
      </span>
      {children}
    </button>
  );
}

const parent = (n: string) => n.slice(0, Math.max(0, n.lastIndexOf("/")));
const base = (n: string) => n.slice(n.lastIndexOf("/") + 1);
const join = (a: string, b: string) => (a ? a + "/" + b : b);
const inside = (p: string, n: string) => n === p || n.startsWith(p + "/");
const compact = (paths: string[]) =>
  paths.filter((n) => n && !paths.some((p) => p !== n && inside(p, n)));
const selectedItems = (names: string[], stamps: Record<string, string>) =>
  names.map((path) => ({ path, stamp: stamps[path] }));
export function ExplorerEdit({
  depth,
  kind,
  name = "",
  disabled,
  submit,
  cancel,
  children,
  directory = false,
}: {
  depth: number;
  kind: "folder" | "file" | "rename";
  name?: string;
  disabled: boolean;
  submit: (value: string) => void;
  cancel: () => void;
  children?: React.ReactNode;
  directory?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  const label = t(
    kind === "rename"
      ? "重命名"
      : kind === "folder"
        ? "新建文件夹"
        : "新建文件",
  );
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.scrollIntoView({ block: "nearest" });
    el.focus({ preventScroll: true });
    const dot = el.value.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 && !directory ? dot : el.value.length);
  }, [kind, name, directory]);
  return (
    <form
      className="rs-inline-rename workspace-edit"
      style={treeLevel(depth, 6).style}
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled) submit(field.current!.value.trim());
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !disabled) {
          e.preventDefault();
          cancel();
        }
      }}
    >
      <input
        ref={field}
        aria-label={label}
        placeholder={label}
        defaultValue={name}
        readOnly={disabled}
      />
      <button type="submit" disabled={disabled} title={t("确认")}>
        ✓
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={cancel}
        title={t("取消")}
      >
        <X size={13} />
      </button>
      {children}
    </form>
  );
}

type Item = { path: string; stamp: string };
type Clip = { action: "move" | "copy"; items: Item[]; bundle?: string };
type Operation = {
  action: string;
  items?: Item[];
  target?: string;
  name?: string;
  bundle?: string;
  batch?: string;
  references?: boolean;
};
type ProjectTreeProps = {
  kind: "ex" | "wa";
  badge?: (path: string) => React.ReactNode;
  root: string;
  title: string;
  renameRoot: RenameTitle;
  dirs: string[];
  files: string[];
  stamps: Record<string, string>;
  selected: string[];
  select: (paths: string[]) => void;
  current?: string;
  collapsed: string[];
  fold: (paths: string[]) => void;
  create: (folder: boolean, parent: string) => void;
  edit?: { where: string; name: string; kind: string };
  endEdit: () => void;
  save: (folder: boolean, name: string) => Promise<void>;
  execute: (operation: Operation) => Promise<void>;
  open: (path: string, side: boolean) => void;
  reveal: (path: string) => void;
  share: (paths: string[]) => void;
  download?: (path: string) => void;
  openRoot: () => void;
  refresh: () => void;
  upload: (files: File[], dir: string) => void;
  drag: (dt: DataTransfer, path: string) => void;
  fileActions?: (path: string, origin: HTMLElement) => EntryAction[];
  more?: EntryAction[];
  trash: { id: string; paths: string[]; time: number }[];
  bundles?: Map<string, string[]>;
  rewrite?: boolean;
  pathOverride?: string;
  revealOverride?: () => void;
  footer?: React.ReactNode;
  children?: React.ReactNode;
};

const names = new Intl.Collator(undefined, { numeric: true });

type TreeHandlers = {
  toggle: (path: string) => void;
  pick: (path: string, event: React.MouseEvent) => void;
  open: (path: string) => void;
  key: (event: React.KeyboardEvent<HTMLButtonElement>, path: string) => void;
  menu: (event: React.MouseEvent<HTMLButtonElement>, path: string) => void;
  start: (event: React.DragEvent, path: string, name: string) => void;
  end: () => void;
  dropProps: (path: string) => Pick<React.HTMLAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop">;
};

// Keep inactive rows out of the render path when editing or changing tabs.
// The ref is refreshed after each commit, including multi-select and drag state.
const ProjectRow = React.memo(function ProjectRow({
  actions, path, count, badge, parentName, ...props
}: RowProps & {
  actions: React.RefObject<TreeHandlers>;
  path: string;
  count?: number;
  badge?: React.ReactNode;
  parentName: string;
}) {
  return (
    <ExplorerRow {...props}
      toggle={() => actions.current.toggle(path)}
      onClick={e => actions.current.pick(path, e)}
      onDoubleClick={() => actions.current.open(path)}
      onKeyDown={e => actions.current.key(e, path)}
      onContextMenu={e => actions.current.menu(e, path)}
      onDragStart={e => actions.current.start(e, path, props.label)}
      onDragEnd={() => actions.current.end()}
      onDragOver={e => actions.current.dropProps(path).onDragOver(e)}
      onDragLeave={e => actions.current.dropProps(path).onDragLeave(e)}
      onDrop={e => actions.current.dropProps(path).onDrop(e)}
    >
      {parentName && <small className="rs-search-parent">{parentName}</small>}
      {count != null && <small>{count}</small>}
      {badge}
    </ExplorerRow>
  );
});

export function ProjectFileTree(props: ProjectTreeProps) {
  const {
    root,
    title,
    dirs,
    files,
    stamps,
    selected,
    select,
    current,
    collapsed,
    fold,
    create,
    edit,
    endEdit,
    save,
    execute,
    open,
    reveal,
    openRoot,
    refresh,
    upload,
    drag,
    fileActions,
    more,
    trash,
    bundles,
    rewrite,
    pathOverride,
    revealOverride,
    children,
    footer,
  } = props;
  const desk = useDesk();
  const [picker, pickDestination] = useState<Destination>();
  const [query, filter] = useState<string | null>(null),
    [clip, setClip] = useState<Clip>(),
    [over, hover] = useState<string>(),
    [rename, setRename] = useState<string>(),
    [history, showHistory] = useState(false),
    [deleting, confirm] = useState<string[]>(),
    [error, warn] = useState(""),
    [busy, setBusy] = useState(false),
    [refs, adjust] = useState(true);
  const lock = useRef(false),
    tree = useRef<HTMLElement>(null),
    moving = useRef<Clip>(undefined),
    anchor = useRef(""),
    uploading = useRef<HTMLInputElement>(null),
    destination = useRef("");
  const creating = !!edit;
  const target = selected[0] || "";
  // Rebuild sibling order only when the file inventory changes. Mouse,
  // keyboard, drag and draft updates all share this read-only index.
  const { directory, grouped, nodes, all } = React.useMemo(() => {
    const directory = new Set(dirs);
    directory.add("");
    const grouped = new Map<string, string>();
    bundles?.forEach((list, key) => list.forEach((n) => grouped.set(n, key)));
    const nodes = new Map<string, string[]>();
    const all = [...dirs, ...files].sort(
      (a, b) =>
        Number(directory.has(b)) - Number(directory.has(a)) ||
        names.compare(base(a), base(b)),
    );
    for (const n of all) {
      const where = grouped.get(n) ?? parent(n);
      const siblings = nodes.get(where);
      if (siblings) siblings.push(n);
      else nodes.set(where, [n]);
    }
    return { directory, grouped, nodes, all };
  }, [dirs, files, bundles]);
  const folder = (n: string) =>
    directory.has(n) ? n : (grouped.get(n) ?? parent(n));
  const shown: string[] = [];
  const term = (query || "").toLowerCase().trim();
  const selectedPaths = new Set(selected);
  const collapsedPaths = new Set(collapsed);
  const closed = (n: string) => collapsedPaths.has(n);
  function expand(n: string) {
    fold(collapsed.filter((k) => k !== "" && !inside(k, n)));
  }
  function toggle(n: string) {
    fold(closed(n) ? collapsed.filter((k) => k !== n) : [...collapsed, n]);
  }
  function start(folderFlag: boolean, n = target) {
    const p = folder(n);
    filter(null);
    setRename(undefined);
    expand(p);
    create(folderFlag, p);
  }
  function chooseUpload(n: string) {
    destination.current = folder(n);
    uploading.current?.click();
  }
  const common = explorerCommands(
    () => {
      expand("");
      filter("");
    },
    refresh,
    () => {
      filter(null);
      fold([...directory]);
      select([]);
    },
  );
  const recent = { label: t("最近删除…"), run: () => showHistory(true) };
  const treeActions = (destinationPath: string) => [
    ...common,
    recent,
    { label: t("打开当前文件夹"), run: openRoot },
    { label: t("上传"), run: () => chooseUpload(destinationPath) },
    ...(more || []).map((action) => ({
      ...action,
      run: () => {
        // Extra tree sections are hidden while the file list is filtered.
        filter(null);
        action.run?.();
      },
    })),
  ];
  const itemsFor = (n: string) =>
    bundles?.has(n)
      ? [n]
      : selectedPaths.has(n)
        ? compact(selected.filter((p) => !bundles?.has(p)))
        : n
          ? [n]
          : [];
  const operation = (action: "copy" | "move", names: string[]): Clip => {
    const bundle = names.length === 1 && bundles?.get(names[0]);
    return {
      action,
      items: selectedItems(bundle || names, stamps),
      ...(bundle ? { bundle: parent(names[0]) } : {}),
    };
  };
  async function perform(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    warn("");
    try {
      await fn();
    } catch (e) {
      warn(String(e instanceof Error ? e.message : e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function transfer(data: Clip, to: string, updateRefs = refs) {
    if (
      data.action === "move" &&
      data.bundle === undefined &&
      data.items.every((i) => parent(i.path) === to)
    )
      return;
    void perform(async () => {
      await execute({ ...data, target: to, references: updateRefs });
      if (data.action === "move") setClip(undefined);
      filter(null);
      expand(to);
    });
  }
  const restore = (batch: string) =>
    void perform(async () => {
      await execute({ action: "restore", batch });
      showHistory(false);
    });
  function beginRename(n: string) {
    if (!n) return;
    endEdit();
    filter(null);
    expand(grouped.get(n) ?? parent(n));
    setRename(n);
  }
  function menu(e: React.MouseEvent | React.KeyboardEvent, n: string) {
    e.preventDefault();
    e.stopPropagation();
    const origin = e.currentTarget as HTMLElement;
    const names = itemsFor(n),
      single = names.length === 1;
    if (!selectedPaths.has(n)) {
      anchor.current = n;
      select(n ? [n] : []);
    }
    const here = destinationAnchor(e as React.MouseEvent<HTMLElement>);
    const chooseDest = (op: Clip["action"]) => () => {
      const data = operation(op, names);
      pickDestination({
        anchor: here,
        operation: op,
        paths: names,
        run: (where, rewrite) => transfer(data, where, rewrite),
      });
    };
    const file = single && !directory.has(n),
      virtual = bundles?.has(n);
    const entries = fileCommands({
      open: file ? () => open(n, false) : undefined,
      side: file ? () => open(n, true) : undefined,
      chat: names.length && names.every(path => !!path && !directory.has(path) && !bundles?.has(path))
        ? () => desk.sendToChat({projectPaths: names})
        : undefined,
      share: names.length && names.every(path => !directory.has(path) && !bundles?.has(path))
        ? () => props.share(names)
        : undefined,
      download: n && file && !virtual && props.download ? () => props.download(n) : undefined,
      file: () => start(false, n),
      folder: () => start(true, n),
      upload: n && single && directory.has(n) && !virtual ? () => chooseUpload(n) : undefined,
      cut: n ? () => setClip(operation("move", names)) : undefined,
      copy: n ? () => setClip(operation("copy", names)) : undefined,
      duplicate: n && names.every(p => !bundles?.has(p) && parent(p) === parent(n))
        ? () => transfer(operation("copy", names), parent(n)) : undefined,
      name: n && !virtual ? () => void navigator.clipboard.writeText(
        names.map(p => p.split("/").pop()).join("\n"),
      ).catch(e => warn(e.message)) : undefined,
      paste: clip ? () => transfer(clip, folder(n)) : undefined,
      moveTo: n ? chooseDest("move") : undefined,
      copyTo: n ? chooseDest("copy") : undefined,
      rename: !n
        ? () => props.renameRoot(here)
        : single
          ? () => beginRename(n)
          : undefined,
      trash: n ? () => confirm(names) : undefined,
      path: () => copyPaths(names, true),
      relative: () => copyPaths(names, false),
      reveal: single || !n ? () => reveal(virtual ? parent(n) : n) : undefined,
    }, names.length, !n ? treeActions("") : single && !virtual ? fileActions?.(n, origin) : []);
    const r = origin.getBoundingClientRect();
    const pointer = "clientX" in e && (e.clientX || e.clientY);
    desk.setMenu({
      origin,
      x: pointer ? e.clientX : r.left + 6,
      y: pointer ? e.clientY : r.bottom,
      actions: entries,
    });
  }
  function copyPaths(names: string[], absolute: boolean) {
    const list = (names.length ? names : [""]).flatMap(
      (n) => bundles?.get(n) || [n],
    );
    void navigator.clipboard
      .writeText(
        list
          .map((n) => (absolute ? (n ? join(root, n) : root) : n || "."))
          .join("\n"),
      )
      .catch((e) => warn(e.message));
  }
  function keyDown(e: React.KeyboardEvent, n: string) {
    const mod = e.metaKey || e.ctrlKey,
      k = e.key.toLowerCase(),
      names = itemsFor(n);
    if (k === "contextmenu" || (e.shiftKey && k === "f10")) return menu(e, n);
    if (mod && k === "a") select(shown.filter(Boolean));
    else if (mod && k === "f") {
      expand("");
      filter("");
    } else if (mod && k === "c" && e.altKey) copyPaths(names, true);
    else if (mod && (k === "c" || k === "x") && n)
      setClip(operation(k === "x" ? "move" : "copy", names));
    else if (mod && k === "v" && clip) transfer(clip, folder(n));
    else if (mod && k === "z" && trash.length) restore(trash[0].id);
    else if (k === "f2") {
      if (n) beginRename(n);
      else props.renameRoot(atButton(e.currentTarget as HTMLElement));
    } else if ((k === "delete" || (mod && k === "backspace")) && n)
      confirm(names);
    else if (k === "enter") directory.has(n) ? toggle(n) : open(n, mod);
    else if (k === "escape") {
      filter(null);
      setClip(undefined);
      warn("");
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function pick(n: string, e: React.MouseEvent) {
    if (!n) {
      anchor.current = "";
      select([]);
      return;
    }
    if (e.shiftKey && anchor.current && shown.includes(anchor.current)) {
      const a = shown.indexOf(anchor.current),
        b = shown.indexOf(n);
      select(shown.slice(Math.min(a, b), Math.max(a, b) + 1).filter(Boolean));
      return;
    }
    anchor.current = n;
    select(
      e.ctrlKey || e.metaKey
        ? selectedPaths.has(n)
          ? selected.filter((p) => p !== n)
          : [...selected, n]
        : [n],
    );
  }
  useEffect(() => {
    if (over === undefined || !closed(over)) return;
    const timer = setTimeout(() => expand(over), 550);
    return () => clearTimeout(timer);
  }, [over, collapsed.join("\n")]);
  useEffect(() => {
    if (!target || !files.includes(target)) return;
    expand(grouped.get(target) ?? parent(target));
    const frame = requestAnimationFrame(() =>
      tree.current
        ?.querySelector("[aria-selected=true]")
        ?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [target]);
  function dropProps(n: string) {
    const where = folder(n);
    const canDrop = () =>
      !moving.current?.items.some(
        (i) => inside(i.path, where) || grouped.get(i.path) === where,
      );
    return {
      onDragOver(e: React.DragEvent) {
        if (!moving.current && !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        const copy = e.altKey || e.ctrlKey;
        const valid =
          canDrop() &&
          (copy ||
            !moving.current ||
            moving.current.bundle !== undefined ||
            moving.current.items.some((i) => parent(i.path) !== where));
        e.dataTransfer.dropEffect = valid
          ? copy || !moving.current
            ? "copy"
            : "move"
          : "none";
        hover(valid ? where : undefined);
      },
      onDragLeave(e: React.DragEvent) {
        if (!e.currentTarget.contains(e.relatedTarget as Node))
          hover((old) => (old === where ? undefined : old));
      },
      onDrop(e: React.DragEvent) {
        if (!moving.current && !e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        hover(undefined);
        if (!canDrop()) return;
        if (moving.current)
          transfer(
            {
              ...moving.current,
              action: e.altKey || e.ctrlKey ? "copy" : "move",
            },
            where,
          );
        else upload(Array.from(e.dataTransfer.files), where);
        moving.current = undefined;
      },
    };
  }
  function inline(depth: number) {
    const existing = creating ? undefined : rename;
    const name = existing ? base(existing) : edit?.name || "";
    const cancel = () => {
      warn("");
      setRename(undefined);
      endEdit();
    };
    return (
      <ExplorerEdit
        key={"edit:" + (existing || name)}
        depth={depth}
        kind={existing ? "rename" : edit?.kind === "folder" ? "folder" : "file"}
        name={name}
        disabled={busy}
        directory={existing ? directory.has(existing) : edit?.kind === "folder"}
        cancel={cancel}
        submit={(value) => {
          if (!value || value === "." || value === ".." || /[\\/]/.test(value))
            return warn(t("文件名无效"));
          if (existing && value === name) return cancel();
          const candidate = join(
            existing ? parent(existing) : edit!.where,
            value,
          );
          if (
            directory.has(candidate) ||
            files.includes(candidate) ||
            (creating &&
              bundles?.get(edit!.where)?.some((path) => base(path) === value))
          )
            return warn(t("名称已存在"));
          void perform(async () => {
            if (existing)
              await execute({
                ...operation("move", [existing]),
                action: "rename",
                name: join(parent(existing), value),
                references: refs,
              });
            else await save(edit?.kind === "folder", join(edit!.where, value));
            cancel();
          });
        }}
      >
        {rewrite && existing && (
          <label title={t("更新引用路径")}>
            <input
              type="checkbox"
              checked={refs}
              onChange={(e) => adjust(e.target.checked)}
            />
          </label>
        )}
      </ExplorerEdit>
    );
  }
  const handlers: TreeHandlers = {
    toggle(n) { anchor.current = n; select(n ? [n] : []); toggle(n); },
    pick,
    open(n) { if (directory.has(n)) toggle(n); else open(n, false); },
    key: keyDown,
    menu,
    start(e, n, name) {
      const names = itemsFor(n);
      if (!selectedPaths.has(n)) {
        anchor.current = n;
        select([n]);
      }
      moving.current = operation("move", names);
      treeDragImage(e, name, names.length);
      e.dataTransfer.effectAllowed = "copyMove";
      drag(e.dataTransfer, n);
    },
    end() { moving.current = undefined; hover(undefined); },
    dropProps,
  };
  const events = useRef(handlers);
  React.useLayoutEffect(() => { events.current = handlers; });
  function row(n: string, depth: number): React.ReactNode {
    const expanded = directory.has(n) ? !closed(n) : undefined;
    if (n && rename === n && !creating) return inline(depth);
    shown.push(n);
    const chosen = n ? selectedPaths.has(n) : !selected.length && !pathOverride;

    const name = n ? base(n) : title;
    return (
      <React.Fragment key={n}>
        <ProjectRow
          path={n}
          parentName={term ? parent(n) : ""}
          count={bundles?.get(n)?.length}
          actions={events}
          badge={props.badge?.(n)}
          draggable={!!n && !busy}
          label={name}
          title={bundles?.has(n) ? t("编译文件") : n ? join(root, n) : root}
          data-path={directory.has(n) && n && rootClass === "ex" ? n + "/" : n}
          data-explorer-path={n}
          aria-selected={chosen}
          depth={depth}
          expanded={expanded}
          className={
            (rootClass === "ex"
              ? n
                ? directory.has(n)
                  ? "ex-folder"
                  : "ex-row"
                : "ex-tree-root"
              : n
                ? "wa-treeitem"
                : "wa-root") +
            (chosen ? " selected" : "") +
            (current === n ? " current-file" : "") +
            (over === n ? " drop-target" : "") +
            (clip?.action === "move" && clip.items.some((i) => i.path === n)
              ? " cut"
              : "")
          }
        />
        {expanded && (!term || !n) && (
          <>
            {edit?.where === n && inline(depth + 1)}
            {(term
              ? all.filter((p) => p.toLowerCase().includes(term))
              : nodes.get(n) || []
            ).map((p) => row(p, depth + 1))}
          </>
        )}
      </React.Fragment>
    );
  }
  const rootClass = props.kind;
  return (
    <>
      {picker && (
        <DestinationPicker
          data={picker}
          dirs={dirs}
          title={title}
          rewrite={rewrite}
          close={() => pickDestination(undefined)}
        />
      )}
      <ExplorerHeader
        create={(dir) => start(dir)}
        actions={treeActions(target)}
      />
      <input
        ref={uploading}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          upload(Array.from(e.target.files || []), destination.current);
          e.target.value = "";
        }}
      />
      <ExplorerFilter
        query={query}
        filter={filter}
        next={() =>
          tree.current
            ?.querySelectorAll<HTMLButtonElement>("[data-explorer-path]")[1]
            ?.focus()
        }
      />
      <nav
        ref={tree}
        className={
          "workspace-explorer-list rs-explorer-list " +
          (rootClass === "ex" ? "ex-tree ex-scroll" : "wa-scroll")
        }
        role="tree"
        aria-label={t("文件")}
        aria-multiselectable="true"
        onKeyDown={navigateTree}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            upload(Array.from(e.clipboardData.files), folder(target));
          }
        }}
        onClick={(e) => {
          if (e.currentTarget === e.target) pick("", e);
        }}
        onContextMenu={(e) => {
          if (e.currentTarget === e.target) menu(e, "");
        }}
        {...dropProps("")}
      >
        <ThemeSidebar />
        {row("", 0)}
        {!term && children}
        <FolderNameHint />
      </nav>
      {error && (
        <div className="rs-explorer-status has-error" role="alert">
          <span>{error}</span>
          <button onClick={() => warn("")}>
            <X size={13} />
          </button>
        </div>
      )}
      <WorkingPath
        root={root}
        path={
          pathOverride ??
          (selected.length === 1 && !bundles?.has(target) ? target : "")
        }
        reveal={
          revealOverride ||
          (() =>
            reveal(
              selected.length === 1 && !bundles?.has(target) ? target : "",
            ))
        }
      />
      {footer}
      {deleting && (
        <Modal title="删除…" close={() => !busy && confirm(undefined)}>
          <div className="rs-form">
            <p>{t("可在目录菜单的「最近删除」中恢复。")}</p>
            <ul className="rs-trash-paths">
              {deleting.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
            {error && <p role="alert">{error}</p>}
            <footer>
              <Button disabled={busy} onClick={() => confirm(undefined)}>
                {t("取消")}
              </Button>
              <Button
                primary
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    await execute({
                      ...operation("move", deleting),
                      action: "trash",
                    });
                    confirm(undefined);
                  })
                }
              >
                {t("移至废纸篓")}
              </Button>
            </footer>
          </div>
        </Modal>
      )}
      {history && (
        <Modal title="最近删除" close={() => showHistory(false)}>
          <div className="rs-trash-history">
            {!trash.length && <p>{t("废纸篓为空")}</p>}
            {trash.map((b) => (
              <div key={b.id}>
                <div>
                  <strong title={b.paths.join("\n")}>
                    {b.paths.join(", ")}
                  </strong>
                  <small>{new Date(b.time * 1000).toLocaleString()}</small>
                </div>
                <Button disabled={busy} onClick={() => restore(b.id)}>
                  {t("恢复")}
                </Button>
              </div>
            ))}
            {error && <p role="alert">{error}</p>}
          </div>
        </Modal>
      )}
    </>
  );
}
