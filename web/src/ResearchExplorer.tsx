import { downloadProjectFile, shareFile } from "./FileShare";
import type { RenameTitle } from "./NameEditor";
import { ThemeSidebar } from "./appearance";
import {
  ExplorerEdit,
  fileCommands,
  DestinationPicker,
  destinationAnchor,
  type Destination,
  ExplorerRow,
  ExplorerHeader,
  ExplorerFilter,
  explorerCommands,
} from "./WorkspaceExplorer";
import { useExplorerSurface } from "./liveContext";
import { useTransfers } from "./ResearchTransfer";
import { tr } from "./writingUtils";
import { treeDragImage } from "./treeDrag";
import { FolderNameHint, WorkingPath } from "./FolderNameHint";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Ellipsis,
  FilePlus2,
  FileText,
  Folder,
  History,
  FolderOpen,
  FolderPlus,
  PanelLeftClose,
  Search,
  Undo2,
  X,
} from "lucide-react";
import { api, Button, Modal, Row } from "./shared";
import { t } from "./locale";
import { EntryAction, useDesk } from "./workspaceUI";
import {
  absolutePath,
  ancestors,
  explorerMime,
  externalFiles,
  FileResult,
  inside,
  isRunSnapshot,
  parentPath,
  remap,
} from "./researchExplorerPaths";

type Item = { path: string; name: string; dir: boolean; stamp: string };
type Selection = Pick<Item, "path" | "stamp">;
type Clip = { op: "move" | "copy"; items: Selection[] };
type Props = {
  renameRoot: RenameTitle;
  data: Row;
  prefix: string;
  storageKey: string;
  rows: Item[];
  revision: number;
  active: string;
  selectionVisible: boolean;
  onSelect: () => void;
  reveal: { path: string; expand?: boolean } | null;
  onRevealed: () => void;
  open: (path: string) => void;
  side: (path: string) => void;
  create: (kind: string, parent: string) => void;
  access: (path: string) => void;
  terminal: (path: string) => void;
  rebind: () => void;
  choosing: boolean;
  refresh: () => void;
  changed: (result: FileResult) => void;
  error: (message: string) => void;
};
function saved<T>(key: string, fallback: T, storage = localStorage): T {
  try {
    return JSON.parse(storage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function TreeAction({
  label,
  icon,
  click,
  disabled = false,
}: {
  label: string;
  icon: React.ReactNode;
  click: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="rs-icon"
      title={t(label)}
      aria-label={t(label)}
      onClick={click}
      disabled={disabled}
    >
      {icon}
    </button>
  );
}
export default function ResearchExplorer({
  data,
  prefix,
  storageKey,
  rows,
  revision,
  active,
  selectionVisible,
  onSelect,
  reveal,
  onRevealed,
  open,
  side,
  create,
  access,
  terminal,
  rebind,
  renameRoot,
  choosing,
  refresh,
  changed,
  error,
}: Props) {
  const [picker, pickDestination] = useState<Destination>();
  const bridge = useTransfers();
  const uploading = useRef<HTMLInputElement>(null);
  const uploadPath = useRef("");
  const desk = useDesk(),
    rootName = data.project.title;
  const root: Item = { path: "", name: rootName, dir: true, stamp: "" };
  const stateKey = storageKey + ":explorer";
  const [expanded, expand] = useState<string[]>(() =>
      saved(stateKey + ":expanded", []),
    ),
    [rootOpen, rootToggle] = useState(() => saved(stateKey + ":root", true)),
    [selected, select] = useState<string[]>(() =>
      saved(stateKey + ":selection", []),
    ),
    [children, branches] = useState<Record<string, Item[]>>({}),
    [clip, setClip] = useState<Clip | null>(() =>
      saved(stateKey + ":clipboard", null, sessionStorage),
    ),
    [over, dragOver] = useState<string | null>(null),
    [rename, setRename] = useState<string | null>(null),
    [creating, startCreate] = useState<{ dir: boolean; where: string }>(),
    [deleting, setDeleting] = useState<Selection[] | null>(null),
    [stopJobs, setStopJobs] = useState<string[]>([]),
    [stopping, setStopping] = useState(false),
    [trash, setTrash] = useState<Row[] | null>(null),
    [purge, setPurge] = useState<Row | null>(null),
    [undo, setUndo] = useState(""),
    [query, setQuery] = useState<string | null>(null),
    [offset, setOffset] = useState(0),
    [matches, setMatches] = useState<{
      term: string;
      offset: number;
      items: Item[];
      more: boolean;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const anchor = useRef(""),
    branchSnapshot = useRef(""),
    tree = useRef<HTMLElement>(null),
    locked = useRef(false),
    pendingRow = useRef<{ path: string; focus: boolean } | null>(null),
    dragging = useRef<Selection[]>([]),
    hover = useRef<ReturnType<typeof setTimeout> | null>(null),
    hoverPath = useRef<string | null>(null);
  const term = query?.trim() || "";
  const page =
    matches?.term === term && matches.offset === offset ? matches : null;
  function filter(value: string | null) {
    setQuery(value);
    setOffset(0);
  }
  useEffect(() => {
    if (!term || !data.available) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      q: term,
      offset: String(offset),
      folder_key: data.folder_key,
    });
    const timer = setTimeout(() => {
      api(
        prefix + "/explorer/search?" + params,
        "GET",
        undefined,
        controller.signal,
      )
        .then((result) => {
          if (!controller.signal.aborted)
            setMatches({ ...result, term, offset });
        })
        .catch((e) => {
          if (!controller.signal.aborted) {
            setMatches({ term, offset, items: [], more: false });
            setMessage(e.message);
          }
        });
    }, 140);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [prefix, term, offset, revision, data.folder_key, data.available]);
  const visible: Item[] = [];
  function flatten(list: Item[]) {
    for (const row of list) {
      visible.push(row);
      if (row.dir && expanded.includes(row.path))
        flatten(children[row.path] || []);
    }
  }
  if (rootOpen) flatten(rows);
  const all = new Map<string, Item>();
  for (const item of [
    root,
    ...rows,
    ...Object.values(children).flat(),
    ...(page?.items || []),
  ])
    all.set(item.path, item);
  const entries = term ? page?.items || [] : visible;
  const shown = rootOpen ? [root, ...entries] : [root];
  const selectedItem = all.get(selected.at(-1) || "");
  const target = selectedItem || root;
  const tabPath = shown.some((item) => item.path === target.path)
    ? target.path
    : root.path;
  const folderOpen = (path: string) =>
    path === "" ? rootOpen : expanded.includes(path);
  useEffect(()=>{
    const copied=bridge?.finished;
    if(copied?.direction!=="download"||copied.picker)return;
    filter(null);
    rootToggle(true);
    expand(old=>[...new Set([...old,...ancestors(copied.target),copied.target].filter(Boolean))]);
  },[bridge?.finished]);
  const parent = (item: Item) => (item.dir ? item.path : parentPath(item.path));
  const allowed = (item: Item) =>
    data.available && !data.readonly && !isRunSnapshot(item.path);
  const mayMove = (item: Item) =>
    data.available && !data.readonly && !!item.path;
  const mayDelete = mayMove;
  const mayRename = (item: Item) =>
    mayMove(item) && !isRunSnapshot(parentPath(item.path));
  function revealPath(path: string) {
    pendingRow.current = { path, focus: false };
    rootToggle(true);
    expand((old) => [...new Set([...old, ...ancestors(path)])]);
    select([path]);
    anchor.current = path;
  }
  useEffect(() => {
    localStorage.setItem(stateKey + ":expanded", JSON.stringify(expanded));
  }, [stateKey, expanded]);
  useEffect(() => {
    localStorage.setItem(stateKey + ":selection", JSON.stringify(selected));
  }, [stateKey, selected]);
  useExplorerSurface(selected, expanded);
  useEffect(() => {
    localStorage.setItem(stateKey + ":root", JSON.stringify(rootOpen));
  }, [stateKey, rootOpen]);
  useEffect(() => {
    if (clip)
      sessionStorage.setItem(stateKey + ":clipboard", JSON.stringify(clip));
    else sessionStorage.removeItem(stateKey + ":clipboard");
  }, [stateKey, clip]);
  useEffect(() => {
    if (reveal) {
      filter(null);
      revealPath(reveal.path);
      if (reveal.expand && reveal.path)
        expand((old) => [...new Set([...old, reveal.path])]);
      onRevealed();
    }
  }, [reveal, onRevealed]);
  useEffect(() => {
    if (!data.available || !rootOpen) return;
    const openPaths = new Set(expanded);
    const livePaths = expanded.filter((path) =>
      ancestors(path).every((p) => openPaths.has(p)),
    );
    if (!livePaths.length) {
      branchSnapshot.current = "";
      branches((old) => Object.keys(old).length ? {} : old);
      return;
    }
    const controller = new AbortController();
    api(
      prefix + "/tree/branches",
      "POST",
      { paths: livePaths, folder_key: data.folder_key, known: branchSnapshot.current },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted || result.unchanged) return;
        branchSnapshot.current = result.snapshot;
        branches(result.branches);
      })
      .catch((e) => {
        if (!controller.signal.aborted) error(e.message);
      });
    return () => controller.abort();
  }, [prefix, data.available, data.folder_key, expanded, revision, rootOpen]);
  useEffect(
    () => () => {
      if (hover.current) clearTimeout(hover.current);
    },
    [],
  );
  function node(path: string) {
    return tree.current?.querySelector<HTMLButtonElement>(
      '[data-explorer-path="' + CSS.escape(path) + '"]',
    );
  }
  function focus(path: string) {
    pendingRow.current = { path, focus: true };
    requestAnimationFrame(locateRow);
  }
  function locateRow() {
    const pending = pendingRow.current;
    if (!pending) return;
    const target = node(pending.path);
    if (!target) return;
    pendingRow.current = null;
    if (pending.focus) target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  useEffect(locateRow, [children, rows, selected, expanded, rootOpen, page]);
  function toggle(path: string) {
    if (path === "") {
      rootToggle((old) => !old);
      return;
    }
    expand((old) =>
      old.includes(path) ? old.filter((p) => p !== path) : [...old, path],
    );
  }
  function pick(
    item: Item,
    e: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
    activate: boolean,
  ) {
    pendingRow.current = null;
    onSelect();
    if (e.shiftKey) {
      const start = shown.findIndex((r) => r.path === anchor.current),
        end = shown.findIndex((r) => r.path === item.path);
      if (start >= 0 && end >= 0) {
        const range = shown.slice(
          Math.min(start, end),
          Math.max(start, end) + 1,
        );
        select(
          range.length === 1
            ? [item.path]
            : range.filter((r) => r.path !== "").map((r) => r.path),
        );
        return;
      }
    }
    anchor.current = item.path;
    if (e.metaKey || e.ctrlKey) {
      if (!item.path) {
        select([""]);
        return;
      }
      select((old) =>
        old.includes(item.path)
          ? old.filter((p) => p !== item.path)
          : [...old.filter(Boolean), item.path],
      );
      return;
    }
    select([item.path]);
    setMessage("");
    if (activate) {
      if (term && item.path) {
        filter(null);
        revealPath(item.path);
        if (item.dir) expand((old) => [...new Set([...old, item.path])]);
        else open(item.path);
        return;
      }
      if (item.dir) toggle(item.path);
      else open(item.path);
    }
  }
  const compact = (items: Item[]) =>
    items
      .filter(
        (item) =>
          item.path &&
          !items.some(
            (other) =>
              other !== item && other.path && inside(item.path, other.path),
          ),
      )
      .map(({ path, stamp, dir }) => ({ path, stamp, dir }));
  function itemsFor(item: Item) {
    return selected.includes(item.path)
      ? selected.map((p) => all.get(p)).filter((v): v is Item => !!v)
      : [item];
  }
  function clearHover() {
    if (hover.current) clearTimeout(hover.current);
    hover.current = null;
    hoverPath.current = null;
    dragOver(null);
  }
  function confirmTrash(items: Item[]) {
    const selection = compact(items);
    const active = (data.runs || []).filter((run: Row) => {
      const record = "runs/" + run.run;
      return (
        ["queued", "running"].includes(run.status) &&
        selection.some(
          ({ path }) =>
            inside(record, path.toLowerCase()) ||
            inside(path.toLowerCase(), record),
        )
      );
    });
    setMessage("");
    setStopJobs(active.map((r: Row) => r.id));
    setDeleting(selection);
  }
  async function action(payload: Row) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setMessage("");
    try {
      const submit = () =>
        payload.op === "purge"
          ? api(prefix + "/explorer/trash/" + payload.batch + "/purge", "PUT", {
              folder_key: data.folder_key,
            })
          : api(prefix + "/explorer", "POST", {
              ...payload,
              folder_key: data.folder_key,
            });
      let result = await submit();
      while (result.op === "stopping") {
        setStopping(true);
        await new Promise((resolve) => setTimeout(resolve, 350));
        result = await submit();
      }
      if (result.op === "confirm_stop") {
        setStopJobs(result.jobs);
        return;
      }
      setRename(null);
      setDeleting(null);
      setPurge(null);
      if (result.op === "purge") {
        setTrash(
          (batches) => batches?.filter((b) => b.id !== result.batch) ?? null,
        );
        if (undo === result.batch) setUndo("");
      } else setTrash(null);
      if (result.op === "trash") setUndo(result.batch || "");
      if (result.op === "restore") setUndo("");
      if (result.op === "move" || result.op === "trash") setClip(null);
      const changes: FileResult["changes"] = result.changes;
      const paths = changes.map((c) => c.to).filter((v): v is string => !!v);
      if (result.changes.length) {
        filter(null);
        expand((old) => [
          ...new Set([
            ...old.map((p) => remap(p, result)).filter((p): p is string => !!p),
            ...paths.flatMap(ancestors),
          ]),
        ]);
        rootToggle(true);
        select(
          paths.length ? paths : [parentPath(result.changes[0].from || "")],
        );
        anchor.current = paths.at(-1) || "";
      }
      changed(result);
      if (paths.length) focus(paths[0]);
      return result;
    } catch (e) {
      if (payload.op === "purge") await history();
      setMessage(e.message);
      refresh();
    } finally {
      locked.current = false;
      setStopping(false);
      setBusy(false);
    }
  }
  function transfer(item: Item, op: Clip["op"]) {
    setClip({ op, items: compact(itemsFor(item)) });
    setMessage("");
    focus(item.path);
  }
  function paste(into: string) {
    if (clip) void action({ ...clip, target: into, duplicate: clip.op === "copy" });
  }
  function beginRename(item: Item) {
    select([item.path]);
    startCreate(undefined);
    setRename(item.path);
    setMessage("");
  }
  async function history() {
    try {
      setTrash(
        await api(
          prefix +
            "/explorer/trash?folder_key=" +
            encodeURIComponent(data.folder_key),
        ),
      );
    } catch (e) {
      setMessage(e.message);
    }
  }
  async function copyPath(items: Item[], absolute: boolean) {
    try {
      await navigator.clipboard.writeText(
        items
          .map((r) =>
            absolute ? absolutePath(data.root, r.path) : r.path || ".",
          )
          .join("\n"),
      );
    } catch (e) {
      setMessage(e.message);
    }
  }
  function newItem(dir: boolean, where: string) {
    filter(null);
    rootToggle(true);
    if (where)
      expand((old) => [...new Set([...old, ...ancestors(where), where])]);
    setRename(null);
    setMessage("");
    startCreate({ dir, where });
  }
  function inlineCreate(level: number) {
    if (!creating) return null;
    const { dir, where } = creating;
    const cancel = () => {
      startCreate(undefined);
      setMessage("");
      focus(where);
    };
    return (
      <ExplorerEdit
        depth={level}
        kind={dir ? "folder" : "file"}
        disabled={busy}
        cancel={cancel}
        submit={async (value) => {
          if (!value || value === "." || value === ".." || /[\\/]/.test(value))
            return setMessage(t("文件名无效"));
          if (locked.current) return;
          locked.current = true;
          setBusy(true);
          try {
            const result = await api(prefix + "/file", "PUT", {
              path: where ? where + "/" + value : value,
              create_in: where,
              folder_key: data.folder_key,
              directory: dir,
              text: "",
            });
            startCreate(undefined);
            setMessage("");
            refresh();
            revealPath(result.path);
            if (dir) expand((old) => [...new Set([...old, result.path])]);
            else open(result.path);
          } catch (e) {
            setMessage(e.message);
          } finally {
            locked.current = false;
            setBusy(false);
          }
        }}
      >
        {!dir && (
          <button
            type="button"
            title={t("新建文件或文件夹")}
            onClick={() => {
              cancel();
              create("file", where);
            }}
          >
            <Ellipsis size={13} />
          </button>
        )}
      </ExplorerEdit>
    );
  }
  function menu(
    e: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>,
    item: Item,
  ) {
    e.preventDefault();
    e.stopPropagation();
    if (locked.current) return;
    const items = itemsFor(item),
      writable = items.every(mayMove),
      single = items.length === 1;
    if (!selected.includes(item.path)) {
      select([item.path]);
      anchor.current = item.path;
    }
    const file = single && !!item.path && !item.dir;
    const here = destinationAnchor(e);
    const to = (op: Clip["op"]) => () =>
      pickDestination({
        anchor: here,
        operation: op,
        paths: compact(items).map((i) => i.path),
        run: (where) =>
          void action({ op, items: compact(items), target: where }),
      });
    const extras: EntryAction[] = [];
    if (single) {
      extras.push({ label: t("在集成终端中打开"), run: () => terminal(parent(item)) });
      extras.push({ label: t("AI 文件权限"), run: () => access(item.path) });
    }
    if (bridge && item.path && items.length)
      extras.push({label:tr("Upload to server…","上传到服务器…"),
        run:()=>bridge.ask({items:compact(items),anchor:here})});
    if (!item.path) extras.push(...headerActions(item));
    const actions = fileCommands({
      open: file ? () => open(item.path) : undefined,
      side: file ? () => side(item.path) : undefined,
      download: file ? () => void downloadProjectFile({
        kind: "research", id: data.project.id, path: item.path, folder_key: data.folder_key,
      }).catch(e => error(e.message)) : undefined,
      chat: items.length && items.every(entry => entry.path && !entry.dir)
        ? () => desk.sendToChat({projectPaths: items.map(i => i.path)})
        : undefined,
      share: items.length && items.every(entry => entry.path && !entry.dir)
        ? () => shareFile(items.map(({path}) => ({
            kind: "research", id: data.project.id, path, folder_key: data.folder_key,
          })))
        : undefined,
      file: allowed(item) ? () => newItem(false, parent(item)) : undefined,
      folder: allowed(item) ? () => newItem(true, parent(item)) : undefined,
      upload: item.path && single && item.dir && allowed(item) ? () => chooseUpload(item) : undefined,
      cut: item.path && writable ? () => transfer(item, "move") : undefined,
      copy: item.path ? () => transfer(item, "copy") : undefined,
      duplicate: item.path && items.every(i => allowed(i) && parentPath(i.path) === parentPath(item.path))
        ? () => void action({ op: "copy", items: compact(items), target: parentPath(item.path), duplicate: true })
        : undefined,
      name: item.path ? () => void navigator.clipboard.writeText(
        items.map(i => i.name).join("\n"),
      ).catch(e => setMessage(e.message)) : undefined,
      paste: clip && allowed(item) ? () => paste(parent(item)) : undefined,
      moveTo: item.path && writable ? to("move") : undefined,
      copyTo: item.path ? to("copy") : undefined,
      rename: !item.path
        ? () => renameRoot(here)
        : single && mayRename(item)
          ? () => beginRename(item)
          : undefined,
      trash: items.every(mayDelete) ? () => confirmTrash(items) : undefined,
      path: () => void copyPath(items, true),
      relative: () => void copyPath(items, false),
      reveal: single ? () => showInFolder(item.path) : undefined,
    }, items.length, extras);
    const origin = e.currentTarget,
      rect = origin.getBoundingClientRect();
    desk.setMenu({
      origin,
      x: "clientX" in e && e.clientX ? e.clientX : rect.left + 6,
      y: "clientY" in e && e.clientY ? e.clientY : rect.bottom,
      actions,
    });
  }
  function showInFolder(path: string) {
    void api(prefix + "/reveal", "POST", {
      path,
      folder_key: data.folder_key,
    }).catch((e) => setMessage(e.message));
  }
  function chooseUpload(item: Item) {
    uploadPath.current = parent(item);
    uploading.current?.click();
  }
  function headerActions(destination: Item | undefined): EntryAction[] {
    return [
      ...explorerCommands(
        () => {
          rootToggle(true);
          filter("");
        },
        refresh,
        () => {
          expand([]);
          rootToggle(false);
          filter(null);
          select([""]);
          anchor.current = "";
          focus("");
        },
      ),
      ...(!data.readonly
        ? [{ label: t("最近删除…"), run: () => void history() }]
        : []),
      {
        label: t("打开当前文件夹"),
        run: () =>
          void api(prefix + "/reveal", "POST", {
            path: "",
            folder_key: data.folder_key,
            open_folder: true,
          }).catch((e) => setMessage(e.message)),
      },
      {
        label: t("上传"),
        disabled: !destination || !allowed(destination),
        run: () => chooseUpload(destination || root),
      },
      {
        label: t("从模板文件创建"),
        disabled: !destination || !allowed(destination),
        run: () => create("template", parent(destination || root)),
      },
      { label: t("更换当前课题的文件夹…"), run: rebind },
    ];
  }
  const copyModifier = (e: React.DragEvent) => e.altKey || e.ctrlKey;
  function dropTarget(e: React.DragEvent, item: Item) {
    const types = Array.from(e.dataTransfer.types);
    if (
      !allowed(item) ||
      (!bridge?.drag.current?.peer && !types.includes(explorerMime) && !types.includes("Files"))
    )
      return false;
    const dest = parent(item);
    if (dragging.current.some((src) => inside(dest, src.path))) return false;
    return true;
  }
  function hoverOver(e: React.DragEvent, item: Item) {
    if (!dropTarget(e, item)) {
      if (e.dataTransfer.types.includes("Files")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
      }
      clearHover();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const dest = parent(item);
    e.dataTransfer.dropEffect =
      bridge?.drag.current?.peer || copyModifier(e) || e.dataTransfer.types.includes("Files")
        ? "copy"
        : "move";
    dragOver(dest);
    if (hoverPath.current === dest) return;
    if (hover.current) clearTimeout(hover.current);
    hoverPath.current = dest;
    if (item.dir && !folderOpen(dest))
      hover.current = setTimeout(
        () =>
          dest
            ? expand((old) => [...new Set([...old, dest])])
            : rootToggle(true),
        550,
      );
  }
  async function drop(e: React.DragEvent, item: Item) {
    e.preventDefault();
    e.stopPropagation();
    const valid = dropTarget(e, item);
    clearHover();
    if (!valid) return;
    const picked=bridge?.drag.current;
    if(picked?.peer) {
      bridge.drag.current=null;
      bridge.start({peer:picked.peer,items:picked.items,direction:"download",target:parent(item)});
      return;
    }
    const raw = e.dataTransfer.getData(explorerMime);
    try {
      if (raw) {
        const input = JSON.parse(raw);
        if (input.scope !== storageKey) return;
        await action({
          op: copyModifier(e) ? "copy" : "move",
          target: parent(item),
          items: input.items,
        });
      } else {
        const entries = await externalFiles(e.dataTransfer);
        if (entries.length)
          await action({ op: "import", target: parent(item), entries });
      }
    } catch (err) {
      setMessage(err.message);
    } finally {
      dragging.current = [];
    }
  }
  function keyDown(e: React.KeyboardEvent<HTMLElement>, item: Item) {
    if (e.target instanceof HTMLInputElement || busy) return;
    const mod = e.metaKey || e.ctrlKey,
      key = e.key.toLowerCase(),
      idx = shown.findIndex((r) => r.path === item.path);
    const navigate = (next: Item | undefined) => {
      if (next) {
        pick(next, { shiftKey: e.shiftKey }, false);
        focus(next.path);
      }
    };
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      menu(e, item);
      return;
    }
    if (mod && key === "a")
      select(shown.length > 1 ? shown.slice(1).map((r) => r.path) : [""]);
    else if (mod && key === "c" && e.altKey)
      void copyPath(itemsFor(item), true);
    else if (mod && key === "c" && item.path) transfer(item, "copy");
    else if (mod && key === "x" && item.path && itemsFor(item).every(mayMove))
      transfer(item, "move");
    else if (mod && key === "v" && clip && allowed(item)) paste(parent(item));
    else if (mod && key === "f") {
      rootToggle(true);
      filter("");
    } else if (mod && key === "z" && undo)
      void action({ op: "restore", batch: undo });
    else if (e.key === "F2" && !item.path) renameRoot(destinationAnchor(e));
    else if (e.key === "F2" && mayRename(item)) beginRename(item);
    else if (
      (e.key === "Delete" || (mod && e.key === "Backspace")) &&
      item.path &&
      itemsFor(item).every(mayDelete)
    )
      confirmTrash(itemsFor(item));
    else if (e.key === "ArrowDown")
      navigate(shown[Math.min(idx + 1, shown.length - 1)]);
    else if (e.key === "ArrowUp") navigate(shown[idx - 1] || root);
    else if (e.key === "Home") navigate(root);
    else if (e.key === "End") navigate(shown.at(-1));
    else if (e.key === "ArrowRight" && item.dir) {
      if (term && item.path) pick(item, {}, true);
      else if (!folderOpen(item.path)) toggle(item.path);
      else {
        const child = shown[idx + 1];
        if (child && (!item.path || parentPath(child.path) === item.path))
          navigate(child);
      }
    } else if (e.key === "ArrowLeft") {
      if (item.dir && (!term || !item.path) && folderOpen(item.path))
        toggle(item.path);
      else if (item.path)
        navigate(term ? root : all.get(parentPath(item.path)));
    } else if (e.key === "Enter" && mod && !item.dir) side(item.path);
    else if (e.key === "Enter") pick(item, {}, true);
    else if (e.key === "Escape") {
      setClip(null);
      setMessage("");
      filter(null);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const showingPath = !message && selected.length <= 1,
    selectedPath = absolutePath(data.root, target.path),
    status =
      message ||
      (selected.length > 1
        ? t("已选择 {n} 项", { n: selected.length })
        : selectedPath);
  return (
    <>
      {picker && (
        <DestinationPicker
          data={picker}
          dirs={[...all.values()]
            .filter((d) => d.dir && allowed(d))
            .map((d) => d.path)}
          title={rootName}
          load={async (path) =>
            (
              await api(
                prefix +
                  "/tree?" +
                  new URLSearchParams({ path, folder_key: data.folder_key }),
              )
            )
              .filter((d) => d.dir && allowed(d))
              .map((d) => d.path)
          }
          close={() => pickDestination(undefined)}
        />
      )}
      <input
        ref={uploading}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (!e.currentTarget.files?.length) return;
          const dt = new DataTransfer();
          for (const file of Array.from(e.currentTarget.files))
            dt.items.add(file);
          e.currentTarget.value = "";
          const target = uploadPath.current;
          void externalFiles(dt)
            .then((entries) => action({ op: "import", target, entries }))
            .catch((err) => setMessage(err.message));
        }}
      />
      <ExplorerHeader
        create={(dir) => newItem(dir, parent(target))}
        disabled={!selectedItem || !allowed(target)}
        actions={headerActions(selectedItem)}
      />
      <ExplorerFilter
        query={query}
        filter={(v) => {
          filter(v);
          if (v === null) focus(target.path);
        }}
        next={() => {
          if (shown[1]) focus(shown[1].path);
        }}
      >
        {(offset > 0 || page?.more) && (
          <>
            <TreeAction
              label="上一页"
              icon={<ChevronLeft size={13} />}
              disabled={!offset}
              click={() => setOffset(Math.max(0, offset - 80))}
            />
            <TreeAction
              label="下一页"
              icon={<ChevronRight size={13} />}
              disabled={!page?.more}
              click={() => setOffset(offset + 80)}
            />
          </>
        )}
      </ExplorerFilter>
      <nav
        ref={tree}
        role="tree"
        aria-multiselectable="true"
        aria-label={t("课题目录")}
        aria-busy={busy || Boolean(term && !page)}
        className="rs-file-tree rs-explorer-list workspace-explorer-list"
        onContextMenu={(e) => {
          if (e.currentTarget !== e.target) return;
          onSelect();
          menu(e, root);
        }}
        onDragOver={(e) => hoverOver(e, root)}
        onDrop={(e) => void drop(e, root)}
        onDragLeave={(e) => {
          if (
            !(e.relatedTarget instanceof Node) ||
            !e.currentTarget.contains(e.relatedTarget)
          )
            clearHover();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            onSelect();
            select([""]);
            anchor.current = "";
          }
        }}
        onPaste={(e) => {
          if (
            e.target instanceof HTMLInputElement ||
            !e.clipboardData.files.length ||
            !allowed(target)
          )
            return;
          e.preventDefault();
          void externalFiles(e.clipboardData)
            .then((entries) =>
              action({ op: "import", target: parent(target), entries }),
            )
            .catch((err) => setMessage(err.message));
        }}
      >
        <ThemeSidebar />
        {shown.map((item) => {
          const isRoot = item.path === "";
          const isOpen = item.dir && (isRoot || !term) && folderOpen(item.path);
          const level = isRoot ? 1 : term ? 2 : item.path.split("/").length + 1;
          const snapshot = isRunSnapshot(item.path);
          const Icon =
            item.dir &&
            snapshot &&
            parentPath(item.path).toLowerCase() === "runs"
              ? History
              : undefined;
          const className =
            "rs-tree-row" +
            (selectionVisible && selected.includes(item.path)
              ? " selected"
              : "") +
            (over === item.path ? " drop-target" : "") +
            (clip?.op === "move" &&
            clip.items.some((src) => inside(item.path, src.path))
              ? " cut"
              : "") +
            (active && active === item.path ? " current-file" : "");
          if (rename === item.path)
            return (
              <ExplorerEdit
                key={item.path}
                depth={level - 1}
                kind="rename"
                name={item.name}
                directory={item.dir}
                disabled={busy}
                cancel={() => {
                  setRename(null);
                  focus(item.path);
                  setMessage("");
                }}
                submit={(name) => {
                  if (name === item.name) {
                    setRename(null);
                    focus(item.path);
                  } else
                    void action({ op: "rename", items: compact([item]), name });
                }}
              />
            );
          return (
            <React.Fragment key={item.path}>
              <ExplorerRow
                label={item.name}
                depth={level - 1}
                icon={Icon}
                expanded={item.dir ? isOpen : undefined}
                toggle={() => pick(item, {}, true)}
                key={item.path}
                data-explorer-path={item.path}
                role="treeitem"
                aria-label={item.name}
                aria-description={
                  snapshot ? t("运行记录，移出后可编辑") : undefined
                }
                aria-level={level}
                aria-selected={selectionVisible && selected.includes(item.path)}
                aria-expanded={item.dir ? isOpen : undefined}
                tabIndex={item.path === tabPath ? 0 : -1}
                className={className}
                title={[
                  absolutePath(data.root, item.path),
                  snapshot && t("运行记录，移出后可编辑"),
                ]
                  .filter(Boolean)
                  .join("\n")}
                data-name-row
                onClick={(e) => pick(item, e, false)}
                onDoubleClick={(e) => {
                  if (!(e.metaKey || e.ctrlKey || e.shiftKey))
                    pick(item, e, true);
                }}
                onContextMenu={(e) => {
                  onSelect();
                  menu(e, item);
                }}
                onKeyDown={(e) => {
                  onSelect();
                  keyDown(e, item);
                }}
                draggable={!isRoot && !busy}
                onDragStart={(e) => {
                  if (isRoot) {
                    e.preventDefault();
                    return;
                  }
                  const items = compact(itemsFor(item));
                  treeDragImage(e, item.name, items.length);
                  dragging.current = items;
                  if(bridge)bridge.drag.current={items};
                  if (!selected.includes(item.path)) select([item.path]);
                  e.dataTransfer.effectAllowed = itemsFor(item).every(mayMove)
                    ? "copyMove"
                    : "copy";
                  e.dataTransfer.setData(
                    explorerMime,
                    JSON.stringify({ scope: storageKey, items }),
                  );
                }}
                onDragOver={(e) => {
                  e.stopPropagation();
                  hoverOver(e, item);
                }}
                onDrop={(e) => void drop(e, item)}
                onDragEnd={() => {
                  dragging.current = [];
                  if(bridge)bridge.drag.current=null;
                  clearHover();
                }}
              >
                {term && parentPath(item.path) && (
                  <small className="rs-search-parent">
                    {parentPath(item.path)}
                  </small>
                )}
              </ExplorerRow>
              {isOpen && creating?.where === item.path && inlineCreate(level)}
            </React.Fragment>
          );
        })}
        {rootOpen && !creating && !entries.length && (
          <div className="rs-tree-empty">
            <p>
              {t(
                term && !page
                  ? "正在查找…"
                  : term
                    ? "没有匹配项"
                    : data.available
                      ? "文件夹为空"
                      : "课题文件夹不可用，请重新选择。",
              )}
            </p>
            {!data.available && (
              <button disabled={choosing} onClick={rebind}>
                {t("打开文件夹…")}
              </button>
            )}
          </div>
        )}
        <FolderNameHint />
      </nav>
      {showingPath && (
        <WorkingPath
          root={data.root}
          path={target.path}
          reveal={() => showInFolder(target.path)}
        />
      )}
      {(!showingPath || undo) && (
        <div className={"rs-explorer-status" + (message ? " has-error" : "")}>
          {!showingPath && (
            <span role="status" title={status}>
              {status}
            </span>
          )}
          {undo && !data.readonly && (
            <button
              aria-label={t("撤销删除")}
              title={t("撤销删除")}
              onClick={() => void action({ op: "restore", batch: undo })}
            >
              <Undo2 size={12} />
            </button>
          )}
        </div>
      )}
      {deleting && (
        <Modal title="删除…" close={() => !busy && setDeleting(null)}>
          <form
            className="rs-form"
            onSubmit={(e) => {
              e.preventDefault();
              void action({
                op: "trash",
                items: deleting,
                stop_jobs: stopJobs,
              });
            }}
          >
            <p>{t("可在目录菜单的「最近删除」中恢复。")}</p>
            {stopJobs.length > 0 && (
              <p>
                {t("移除所选文件前，将停止 {n} 项计算。", {
                  n: stopJobs.length,
                })}
              </p>
            )}
            <ul className="rs-trash-paths">
              {deleting.map((f) => (
                <li key={f.path}>{f.path}</li>
              ))}
            </ul>
            {message && <p role="alert">{message}</p>}
            {stopping && <p role="status">{t("正在停止计算")}</p>}
            <footer>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                {t("取消")}
              </Button>
              <Button primary type="submit" disabled={busy}>
                {t(stopJobs.length ? "停止并移至废纸篓" : "移至废纸篓")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
      {trash !== null && !purge && (
        <Modal title="最近删除" close={() => setTrash(null)}>
          <div className="rs-trash-history">
            {!trash.length && <p>{t("废纸篓为空")}</p>}
            {trash.map((batch) => (
              <div key={batch.id}>
                <div>
                  <strong title={batch.paths.join("\n")}>
                    {batch.paths.join(", ")}
                  </strong>
                  <small>{new Date(batch.time * 1000).toLocaleString()}</small>
                </div>
                <Button
                  disabled={busy || batch.purging}
                  onClick={() =>
                    void action({ op: "restore", batch: batch.id })
                  }
                >
                  {t("恢复")}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    setMessage("");
                    setPurge(batch);
                  }}
                >
                  {t("永久删除")}
                </Button>
              </div>
            ))}
            {message && <p role="alert">{message}</p>}
          </div>
        </Modal>
      )}
      {purge && (
        <Modal title="永久删除" close={() => !busy && setPurge(null)}>
          <div className="rs-form">
            <p>{t("这些文件将从磁盘清除，之后无法从课题废纸篓恢复。")}</p>
            <ul className="rs-trash-paths">
              {purge.paths.map((p: string) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
            {message && <p role="alert">{message}</p>}
            <footer>
              <Button disabled={busy} onClick={() => setPurge(null)}>
                {t("取消")}
              </Button>
              <Button
                disabled={busy}
                onClick={() => void action({ op: "purge", batch: purge.id })}
              >
                {t("永久删除")}
              </Button>
            </footer>
          </div>
        </Modal>
      )}
    </>
  );
}
