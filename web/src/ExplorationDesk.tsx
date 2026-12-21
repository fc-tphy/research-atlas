import { useFileSurface } from "./appearance";
import { useDesk } from "./workspaceUI";
import { shareActions, type ShareTarget } from "./FileShare";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ThemeBackdrop } from "./appearance";
import { useNameEditor, type RenameTitle } from "./NameEditor";
import { Nearby, atButton } from "./Nearby";
import { createPortal } from "react-dom";
import {
  Compass,
  Columns2,
  Rows2,
  Image as ImageIcon,
  ChevronDown,
  ChevronRight,
  BookOpenText,
  StickyNote,
  Plus,
  FileText,
  Send,
  Search,
  Library,
  FolderPlus,
  FolderOpen,
  Trash2,
  Unlink,
  Copy,
  RotateCcw,
  PenLine,
  History,
  PanelRightClose,
  NotebookPen,
  FilePlus2,
  ShieldCheck,
  Paperclip,
  ArrowUpRight,
  Check,
} from "lucide-react";
import { api, Row, Busy } from "./shared";
import { get, store, Icon, tr, short } from "./ExplorationCommon";
import { citationMarkdown } from "./explorationCitation";
import { NotePad, NoteSession } from "./ExplorationNote";
import { ResizablePanes } from "./ResizablePanes";
import { WorkspacePanes, PaneClose, type PaneProps } from "./WorkspacePanes";
import { useTabRead } from "./useTabRead";
import { ResearchTabs } from "./ResearchTabs";
import {
  folderPrefix,
  paperPrefix,
  openFile,
  readLayout,
  closeTab,
  mapSavedTabs,
} from "./researchLayout";
import {
  CatalogAction,
  ProjectTable,
  useProjectCatalog,
} from "./ProjectCatalog";
import { ProjectLinks } from "./ProjectLinks";
import { ProjectControls } from "./ProjectSidebar";
import { ExplorationTree, itemMime, sourcePath } from "./ExplorationTree";
import { t } from "./locale";
import { ExplorerReader, info } from "./ExplorationReader";
import { AiPermissions } from "./AiPermissions";
import { Dialogs } from "./ExplorationDialogs";

function otherDrafts(library: string) {
  const result = [];
  try {
    for (const k of Object.keys(localStorage)) {
      const prefix = "atlas-research-draft:" + library + ":research-space/";
      if (k.startsWith(prefix)) {
        const [owner, path, folder] = k.slice(prefix.length).split(":");
        const d = get(k, null);
        if (folder && typeof d?.text === "string")
          result.push({ kind: "research", owner, path, folder, text: d.text });
      } else if (k.startsWith("ex:" + library + ":") && k.includes(":draft:")) {
        const d = get(k, null);
        if (d && d.id)
          result.push({
            kind: "note",
            owner: d.project,
            path: d.id,
            text: d.text,
          });
      }
    }
    for (const k of Object.keys(sessionStorage)) {
      if (!/^wa-v1-manuscript_[\da-f]+-draft$/.test(k)) continue;
      const owner = k.slice(6, -6);
      for (const d of Object.values(
        JSON.parse(sessionStorage.getItem(k) || "{}"),
      ) as any[])
        if (typeof d.text === "string")
          result.push({ kind: "writing", owner, path: d.name, text: d.text });
    }
  } catch {}
  return result;
}

export default function ExplorationDesk(props: any) {
  const { project, library, rev, open, read = api } = props;
  const [shelf, S] = useState<Row | null>(null),
    [first, V] = useState<Row | null>(null),
    [error, E] = useState("");
  const pid = project?.id;
  useLayoutEffect(() => {
    let live = true;
    E("");
    read("exploration/projects", "PUT")
      .then(async (x) => {
        if (!live) return;
        if (!pid) {
          const last = get("ex:" + library + ":last", "");
          open({
            id: x.items.find((i) => i.id === last)?.id || x.default,
            kind: "course",
          });
          return;
        }
        S(x);
        const v = await read("exploration/" + pid + "/open", "PUT");
        if (live) {
          V(v);
          store("ex:" + library + ":last", pid);
        }
      })
      .catch((e) => live && E(e.message));
    return () => {
      live = false;
    };
  }, [pid]);
  useEffect(() => {
    if (error) read.dropUnused?.();
  }, [error, read]);
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        {shelf && shelf.default !== pid && (
          <button onClick={() => open({ id: shelf.default, kind: "course" })}>
            {tr("Back to", "返回")}{" "}
            {shelf.items.find((i) => i.id === shelf.default)?.title}
          </button>
        )}
      </div>
    );
  if (!shelf || !first || first.id !== pid) return <Busy />;
  return (
    <Workspace
      {...props}
      key={first.id}
      initial={first}
      shelf={shelf}
      refreshShelf={async () => {
        S(await api("exploration/projects", "PUT"));
        props.permissions.refresh();
      }}
    />
  );
}

function Workspace({
  initial,
  shelf,
  refreshShelf,
  read,
  library,
  open,
  rev,
  focus,
  permissions,
  assistant,
  showAssistant,
  ask,
  act,
  quick,
  onContext,
}: any) {
  const ui = useDesk();
  const pid = initial.id,
    base = "exploration/" + pid,
    storage = "ex:" + library + ":" + pid;
  const [view, V] = useState(initial),
    [prefs, Y] = useState<Row>(() =>
      get(storage, {
        tabs: [],
        current: "",
        side: "",
        left: true,
        fold: initial.identity
          ? initial.folders.map((name: string) => name + "/")
          : [],
      }),
    ),
    [menu, M] = useState<Row | null>(null),
    [dialog, D] = useState<Row | null>(null),
    [selected, S] = useState(""),
    [fileEdit, editFile] = useState<Row | null>(null),
    [choosing, choose] = useState(false),
    [anchor, J] = useState<any>(null),
    [clip, Q] = useState<Row>({}),
    [error, E] = useState(""),
    [all, A] = useState(false),
    [backs, B] = useState<Row[]>([]),
    [ready, C] = useState(0),
    [narrow, W] = useState(false),
    [compact, setCompact] = useState(false);
  const desk = useRef<HTMLDivElement>(null),
    pads = useRef(new Map<string, any>()),
    requestNo = useRef(0);
  const [revealAttachments, setRevealAttachments] = useState(false);
  const state = (patch: Row) => {
    if ("showAttachments" in patch) setRevealAttachments(false);
    Y((old) => ({ ...old, ...patch }));
  };
  const itemIndex = React.useMemo(() => {
    const map = new Map<string, Row>();
    for (const list of [view.notes, view.sources, view.citationSources, view.localFiles])
      for (const item of list ?? []) if (!map.has(item.id)) map.set(item.id, item);
    return map;
  }, [view]);
  const by = (id: string) => itemIndex.get(id);
  function shareTarget(item?: Row): ShareTarget | undefined {
    if (item?.asset) return { kind: "asset", id: item.asset };
    if (item?.refs && item.name) return { kind: "exploration", id: pid, path: item.name };
    if (item?.local) return { kind: "exploration", id: pid, path: item.file };
    if (item?.file || ["note", "research", "writing"].includes(item?.kind))
      return { kind: "exploration", id: pid, source: item.id };
  }
  function chatPath(item?: Row) {
    return item?.refs ? item.name : item?.local ? item.file : undefined;
  }
  function sendSources(items: Row[]) {
    const linked = items.filter(item => !item.work && !chatPath(item));
    ui.sendToChat({
      libraryWorks: items.flatMap(item => item.work ? [item.work] : []),
      projectPaths: items.flatMap(item => chatPath(item) ? [chatPath(item)] : []),
      ...(linked.length && {text: linked.map(item => "Explore source · " + (item.title || item.file || "") +
        " · read_atlas source " + item.id).join("\n"),consent:true}),
    });
  }
  const key = storage + ":panes";
  const pathOf = (item: Row) => (item.refs ? item.id : paperPrefix + item.id);
  const idOf = (path: string) =>
    path.startsWith(paperPrefix) ? path.slice(paperPrefix.length) : path;
  const [workspace, setWorkspace] = useState(() => {
    let next = readLayout(key);
    if (!localStorage.getItem(key)) {
      for (const id of [...(prefs.tabs || []), prefs.current]) {
        const item = by(id);
        if (item) next = openFile(next, pathOf(item));
      }
    }
    return next;
  });
  const handoff = useTabRead(workspace, key, path =>
    by(path)?.refs ? base + "/notes/" + path : "");
  const [sessions, publish] = useState<Record<string, any>>({});
  const [noteAnchor, anchorNote] = useState<ReturnType<typeof atButton> | null>(
    null,
  );
  const catalog = useProjectCatalog(
    pid,
    String(rev),
    () => reload().catch(report),
    E,
  );
  const pathFor = (pane) =>
    workspace.tabs.find((t) => t.id === pane.tab)?.path || "";
  const slot = workspace.panes[workspace.active].id;
  const path = pathFor(workspace.panes[workspace.active]);
  const catalogId = path.startsWith(folderPrefix)
    ? path.slice(folderPrefix.length)
    : "";
  const layout: Row = {
    ...prefs,
    current: idOf(path),
    tabs: workspace.tabs.map((t) => idOf(t.path)),
  };
  const current = by(layout.current),
    note = current?.refs ? current : null,
    src = current && !note ? current : null;
  function padFor(pane: string) {
    if (!pads.current.has(pane)) pads.current.set(pane, { current: null });
    return pads.current.get(pane);
  }
  const related = src
    ? view.notes.filter((n) =>
        n.refs.some(
          (r) => r.id === src.id || (src.work && by(r.id)?.work === src.work),
        ),
      )
    : [];
  const companion = src && related.find((n) => n.id === layout.pad);
  const companionSurface = useFileSurface(companion?.name || "");
  const visibleNote =
    companion && workspace.panes.find((p) => pathFor(p) === companion.id);
  const side =
    layout.side === "companion" && (!src || visibleNote)
      ? ""
      : layout.side;
  // The companion editor owns this note while reading. Keep its tab position
  // and group in the saved layout, but expose just one editor in the strip.
  const companionId = side === "companion" ? companion?.id : undefined;
  const stripTabs = companionId
    ? workspace.tabs.filter((tab) => tab.path !== companionId)
    : workspace.tabs;
  useEffect(() => {
    if (layout.current) S(companionId || layout.current);
  }, [companionId, layout.current]);
  const active =
    note || (visibleNote || side === "companion" ? companion : null);
  const pad = padFor(note ? slot : visibleNote?.id || "companion");
  const activePad = useRef(pad);
  activePad.current = pad;
  useEffect(() => anchorNote(null), [side, src?.id]);
  const left = ui.focusPanels ? !!ui.focusPanels.directory :
    layout.left &&
    (!narrow || layout.drawer) &&
    (!side || !compact || layout.drawer);
  const noteIds = new Set<string>(
    workspace.panes
      .map((p) => by(idOf(pathFor(p))))
      .filter((n) => n?.refs)
      .map((n) => n.id),
  );
  if (companion && side === "companion") noteIds.add(companion.id);
  useEffect(() => {
    // An active note waits for its exclusive draft slot before reading.
    // Keep its pending response until that lock is acquired.
    read?.dropUnused?.([...noteIds].map((id) => base + "/notes/" + id));
  }, [workspace.panes, side, companion?.id, read]);
  const sessionRef = useRef(sessions);
  sessionRef.current = sessions;
  useEffect(() => {
    setWorkspace((old) => {
      let next = old;
      for (const tab of old.tabs)
        if (!tab.path.startsWith(folderPrefix) && !by(idOf(tab.path)))
          next = closeTab(next, tab.id);
      return mapSavedTabs(next, (path) =>
        !path.startsWith(folderPrefix) && !by(idOf(path)) ? null : path,
      );
    });
  }, [view]);
  const request = (p) => api(base + "/edit", "POST", p);
  const go = (id) => open({ id, kind: "course" });
  function report(e) {
    E(e.message || String(e));
  }
  async function reload() {
    const seq = ++requestNo.current;
    const x = await api(base);
    if (seq === requestNo.current) V(x);
    return x;
  }
  // /open already returned a full file listing for this mount.
  const lastListingRevision = useRef(rev);
  useEffect(() => {
    if (lastListingRevision.current !== rev) reload().catch(report);
    lastListingRevision.current = rev;
    const fn = () => reload().catch(report);
    window.addEventListener("focus", fn);
    const uploaded = (event: Event) => {
      if ((event as CustomEvent).detail === pid) fn();
    };
    window.addEventListener("atlas-explore-upload", uploaded);
    return () => {
      window.removeEventListener("focus", fn);
      window.removeEventListener("atlas-explore-upload", uploaded);
    };
  }, [rev, pid]);
  useLayoutEffect(() => {
    const el = desk.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      if (!width) return;
      W(prev => width < (prev ? 782 : 770));
      setCompact(prev => width < (prev ? 1042 : 1030));
    };
    measure();
    let frame = 0;
    const obs = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    obs.observe(el);
    return () => { cancelAnimationFrame(frame); obs.disconnect(); };
  }, []);
  useEffect(() => {
    store(storage, layout);
    store(key, workspace);
    for (const id of pads.current.keys())
      if (id !== "companion" && !workspace.panes.some((p) => p.id === id))
        pads.current.delete(id);
  }, [workspace, prefs]);
  useEffect(() => {
    const save = () =>
      Promise.all(
        Object.values(sessionRef.current).map((session) => session.flush()),
      );
    (window as any).__atlasSave = save;
    return () => {
      if ((window as any).__atlasSave === save)
        delete (window as any).__atlasSave;
    };
  }, []);
  useEffect(() => {
    if (!focus?.explore) return;
    openNote(focus.explore, focus.anchor);
  }, [focus?.time]);
  useEffect(() => {
    if (!current || side !== "sources") {
      B([]);
      return;
    }
    let live = true;
    api(
      base +
        "/reverse?" +
        (note ? "note=" : "source=") +
        current.id +
        "&all_projects=" +
        all,
    )
      .then((r) => live && B(r))
      .catch(report);
    return () => {
      live = false;
    };
  }, [current?.id, all, side, view]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e) => {
      if (!(e.target as HTMLElement).closest(".ex-menu")) M(null);
    };
    const key = (e) => {
      if (e.key === "Escape") M(null);
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);
  useLayoutEffect(() => {
    const ctx = () => ({
      project: pid,
      ...(src
        ? {
            source: src.id,
            section: clip.source === src.id ? clip.section || 0 : 0,
          }
        : {}),
      ...((active && pad.current?.get()) || {}),
    });
    const value = ctx(),
      selection =
        (clip.source === src?.id && clip.selection) || value.selection || "";
    onContext({
      ...value,
      text: undefined,
      selection: undefined,
      label: [active?.name, src?.title, selection.slice(0, 80)]
        .filter(Boolean)
        .join(" · "),
    });
    (window as any).__atlasExploration = () => ({
      ...ctx(),
      selection,
      buffers: otherDrafts(library),
    });
    return () => {
      delete (window as any).__atlasExploration;
    };
  }, [active?.id, src?.id, ready, clip, view, slot, sessions]);
  useEffect(() => {
    const insert = (event: CustomEvent) => {
      const { note, project, answer, id } = event.detail;
      const pad = activePad.current;
      const snapshot = pad.current?.get();
      if (project !== pid || !note || snapshot?.note !== note || !answer)
        return;
      event.preventDefault();
      const md =
        "\n\n> **AI · " +
        new Date().toISOString().slice(0, 10) +
        "**\n> " +
        answer.replace(/\n/g, "\n> ") +
        "\n\n<!-- Atlas AI " +
        id +
        " -->\n";
      pad.current.insert(md, true);
    };
    window.addEventListener("atlas-exploration-insert", insert);
    return () => window.removeEventListener("atlas-exploration-insert", insert);
  }, [pid]);
  function changed() {
    C((v) => v + 1);
  }
  function chooseCompanion(id: string) {
    anchorNote(null);
    const index = workspace.panes.findIndex((p) => pathFor(p) === id);
    if (index >= 0) setWorkspace((old) => ({ ...old, active: index }));
    state({ pad: id, side: index >= 0 ? "" : "companion", drawer: false });
  }
  function panel(name: string) {
    if (name === "companion" && visibleNote)
      return chooseCompanion(companion.id);
    state({ side: side === name ? "" : name, drawer: false });
  }
  function revealItem(item?: Row, force = false) {
    if (!item) return;
    S(item.id);
    const localName = item.refs ? item.name : item.local ? item.file : "";
    // Virtual groups have their own state. Restoring a tab must not unfold
    // a group, but an explicit "Show in file tree" must reveal its item.
    if (!localName) {
      if (force) {
        // A one-off reveal must not change the saved tree preference.
        if (item.file && !prefs.showAttachments) setRevealAttachments(true);
        const owner = item.file && view.notes.find((n) =>
          n.attachment_ids?.includes(item.id),
        );
        Y((old) => ({
          ...old,
          left: true,
          drawer: narrow,
          sourceOpen: {
            ...old.sourceOpen,
            [sourcePath(item)]: true,
            ...(item.file ? { [owner?.id || "@unassigned"]: true } : {}),
          },
        }));
      }
      return;
    }
    const parent = localName.slice(0, localName.lastIndexOf("/") + 1);
    Y((old) => ({
      ...old,
      ...(force ? { left: true, drawer: narrow } : {}),
      fold: old.fold.filter((p) => p !== "@root" && !parent.startsWith(p)),
    }));
  }
  function openTab(id: string, focus?: any, side = false, isSource = false) {
    revealItem(by(id));
    Q({});
    J(focus ? { id, slot: side ? null : slot, focus } : null);
    const target = isSource ? paperPrefix + id : id;
    setWorkspace((old) => openFile(old, target, side));
    state({ drawer: false });
  }
  function openNote(id, anchor?: string, side = false) {
    openTab(id, anchor ? { text: anchor } : null, side);
    if (layout.side === "companion") state({ side: "" });
  }
  function openSource(id, where?: Row, side = false) {
    const matching = note?.refs.find((r) => r.id === id);
    const index = workspace.panes.findIndex(
      (p) => pathFor(p) === paperPrefix + id,
    );
    if (!side && index >= 0 && index !== workspace.active) {
      revealItem(by(id));
      Q({});
      J(where ? { id, slot: workspace.panes[index].id, focus: where } : null);
      setWorkspace((old) => ({ ...old, active: index }));
      state({ side: "", pad: matching ? note.id : "", drawer: false });
      return;
    }
    openTab(id, where, side, true);
    if (matching && !side) {
        state({ side: "companion", pad: note.id });
    } else if (
      side ||
      (layout.pad && !by(layout.pad)?.refs?.some((r) => r.id === id))
    ) {
      state({ pad: matching ? note.id : "", side: "" });
    }
  }
  async function registerLocalFile(item: Row) {
    const source = await request({
      op: "open_file",
      name: item.file,
      stamp: item.stamp,
    });
    await reload();
    revealItem(source);
    return source;
  }
  function openItem(item: Row, side = false) {
    if (item.refs) React.startTransition(() => {
      handoff.prepare(item.id, side);
      openNote(item.id, undefined, side);
    });
    else if (item.id.startsWith("disk:") || (item.local && item.file)) {
      act(async () => {
        const source = await registerLocalFile(item);
        openSource(source.id, undefined, side);
      });
    } else openSource(item.id, undefined, side);
  }
  function openFolder(n: Row, side = false) {
    setWorkspace((old) => openFile(old, folderPrefix + n.id, side));
    S("");
    state({ drawer: false, side: "" });
  }
  function openWork(row: Row, side = false, origin = slot) {
    // Preserve the exploration reader, overlays and exact source version.
    act(async () => {
      const item = await request({
        op: "source",
        kind: "work",
        work: row.id,
        asset: row.asset?.id || "",
      });
      await reload();
      setWorkspace((old) => {
        const index = old.panes.findIndex((p) => p.id === origin);
        return index < 0
          ? old
          : openFile({ ...old, active: index }, pathOf(item), side);
      });
      revealItem(item);
      state({ drawer: false, side: "" });
    });
  }
  async function openLocalFolder() {
    M(null);
    if (choosing) return;
    choose(true);
    try {
      const selected = await api(
        "exploration/choose-folder?project=" + encodeURIComponent(pid),
        "POST",
        {},
      );
      if (selected.cancelled) return;
      await Promise.all(
        Object.values(sessionRef.current).map((s: any) => s.flush()),
      );
      const project = await api("exploration/projects", "POST", {
        open: true,
        folder_token: selected.folder_token,
      });
      if (project.id === pid) await reload();
      else go(project.id);
    } catch (e) {
      report(e);
    } finally {
      choose(false);
    }
  }
  function beginFile(kind: string, path: string) {
    M(null);
    const creating = kind === "folder" || kind === "file";
    const parent = creating ? path : path.slice(0, path.lastIndexOf("/") + 1);
    state({
      left: true,
      drawer: narrow,
      fold: layout.fold.filter((f) => f !== "@root" && !parent.startsWith(f)),
    });
    editFile({ kind, parent, path, stamp: view.stamps[path] });
  }
  async function fileAction(payload: Row) {
    const { op, name } = payload;
    if (op === "tree") {
      const affected = view.notes.filter((n) =>
        payload.items.some(
          ({ path }) => n.name === path || n.name.startsWith(path + "/"),
        ),
      );
      const unsaved = affected.filter((n) =>
        ["dirty", "saving"].includes(sessions[n.id]?.status),
      );
      await Promise.all(affected.map((n) => sessions[n.id]?.flush()));
      if (unsaved.length) {
        const latest = await api(base);
        payload.items = payload.items.map((item) =>
          unsaved.some(
            (n) => n.name === item.path || n.name.startsWith(item.path + "/"),
          )
            ? { ...item, stamp: latest.stamps[item.path] }
            : item,
        );
      }
    }
    const result = await request(payload);
    const next = await reload();
    const path = op === "folder" ? name : result.name || "";
    const restored =
      op === "restore" && next.sources.find((s) => !s.local && s.file === path);
    if (restored) {
      revealItem(restored);
      editFile(null);
      return result;
    }
    const item =
      next.notes.find((n) => n.name === path) ||
      next.localFiles.find((n) => n.file === path);
    const parent = item
      ? path.slice(0, path.lastIndexOf("/") + 1)
      : path
        ? path + "/"
        : "";
    Y((old) => ({
      ...old,
      fold: old.fold.filter(
        (key) => key !== "@root" && !parent.startsWith(key),
      ),
    }));
    S(item?.id || parent || "@root");
    if (op === "file") openNote(result.id);
    editFile(null);
    return result;
  }

  function popup(type, item?, parent = "") {
    M(null);
    D({ type, item, parent });
  }
  async function detachSource(id: string) {
    const affected = view.notes.filter((n) => n.refs.some((r) => r.id === id));
    await Promise.all(affected.map((n) => sessions[n.id]?.flush()));
    await request({ op: "detach_source", source: id });
    const target = paperPrefix + id;
    setWorkspace((old) => {
      let next = old;
      for (const tab of old.tabs)
        if (tab.path === target) next = closeTab(next, tab.id);
      return mapSavedTabs(next, (path) => (path === target ? null : path));
    });
    if (src?.id === id) state({ side: "", pad: "" });
    if (selected === id) S("");
    await reload();
  }
  function show(type, item?, event?: any, parent = "", sourceIds?: string[]) {
    if (!["treeMenu", "sourceMenu", "actions", "add", "files"].includes(type)) {
      popup(type, item, parent);
      return;
    }
    event?.preventDefault?.();
    const r = event?.currentTarget?.getBoundingClientRect();
    M({
      type,
      item,
      sourceIds,
      parent,
      x: Math.max(
        6,
        Math.min(
          window.innerWidth - 240,
          event?.type === "contextmenu" ? event.clientX : r?.left || 100,
        ),
      ),
      y: Math.max(
        6,
        Math.min(
          window.innerHeight - (type === "treeMenu" ? 420 : 342),
          event?.type === "contextmenu" ? event.clientY : r?.bottom || 70,
        ),
      ),
    });
  }
  async function newReaderNote(quote = "", where = "") {
    const name =
      src.title
        .replace(/[\\/:]/g, " ")
        .replace(/^\.+/, "")
        .trim()
        .slice(0, 45)
        .trim() || "Reading";
    const x = await request({
      op: "save",
      name,
      source: src.id,
      text: quote,
      location: where,
    });
    await reload();
    state({ pad: x.id, side: "companion", drawer: false });
  }
  function excerpt(pick, kind?: string) {
    if (!src || (!pick.quote && !pick.rects?.length)) return;
    const { label, md } = citationMarkdown(src, pick, kind);
    const linkedPane =
      visibleNote ||
      workspace.panes.find((p) => related.some((n) => n.id === pathFor(p)));
    if (linkedPane && side !== "companion") {
      const target = padFor(linkedPane.id).current;
      if (target?.get()?.note) {
        target.insert(md, true);
        return;
      }
    }
    if (companion && side === "companion") {
      if (!pad.current?.get()?.note) {
        E(
          tr(
            "The note is still loading. Try the selection again.",
            "笔记仍在加载，请稍后再试。",
          ),
        );
        return;
      }
        state({ side: "companion", drawer: false });
      pad.current.insert(md, true);
      return;
    }
    act(() => newReaderNote(md, label));
  }
  function locateSource(id: string, where?: Row) {
    const shown = workspace.panes.find(p => pathFor(p) === paperPrefix + id);
    if (shown && where) {
      J({ id, slot: shown.id, focus: where });
      return;
    }
    openSource(id, where, !!where && !note?.refs?.some(r => r.id === id));
  }
  function link(hash: string, origin: Row) {
    if (!/^#(source|image|note)\//.test(hash)) {
      act(async () => {
        const page = hash.match(/[?#&](?:pdf[-_]?)?page=(\d+)/i)?.[1];
        const path = decodeURIComponent(hash.split(/[?#]/)[0]).normalize();
        const resource = path.match(/\/sources\/(source_[\w-]+)(?:\/file)?$/)?.[1];
        const parts = path.startsWith("/") ? [] : origin.name.split("/").slice(0,-1);
        for (const part of path.split("/")) {
          if (part === "..") parts.pop();
          else if (part && part !== ".") parts.push(part);
        }
        const target = parts.join("/");
        const candidates = [...itemIndex.values()];
        const key = (n: Row) => String(n.file || n.name || n.filename || n.title || "").normalize();
        const exact = candidates.filter(n => key(n) === target);
        const names = candidates.filter(n => key(n).split("/").pop() === parts.at(-1));
        const match = resource ? by(resource) : !path
          ? (src && origin.refs?.some(r => r.id === src.id) ? src : by(origin.refs?.[0]?.id))
          : exact.find(n => !n.id.startsWith("disk:")) || exact[0] || (names.length === 1 && names[0]);
        if (!match) throw new Error(tr("Link not found in this project.", "当前项目中找不到此链接对应的文件。"));
        if (match.refs) return openNote(match.id);
        const source = match.id.startsWith("disk:") ? await registerLocalFile(match) : match;
        locateSource(source.id, page ? {pdf_page_index: Math.max(0, +page - 1)} : undefined);
      });
      return;
    }
    const [kind, id, encoded] = hash.slice(1).split("/");
    try {
      if (kind === "note") {
        const anchor = encoded ? decodeURIComponent(encoded) : "";
        if (by(id)) openNote(id, anchor);
        else popup("linked", { id, anchor });
      }
      if (kind === "image" && by(id)?.format === "image") return openSource(id);
      if (kind === "source" && by(id))
        locateSource(
          id,
          encoded ? JSON.parse(decodeURIComponent(encoded)) : null,
        );
    } catch (e) {
      report(e);
    }
  }
  const addTitle = tr("New", "新建"),
    find = tr("Search notes", "搜索笔记"),
    book = tr("From library", "从文献创建笔记"),
    newNote = tr("New note", "新建笔记");
  const stackedNotes = !!prefs.stackedNotes;
  const companionTools = src && side === "companion" && (
    <>
      <button
        className="ex-companion-choice"
        aria-label={tr("Switch companion notes", "切换伴读笔记")}
        data-count={related.length}
        aria-haspopup="menu"
        aria-expanded={!!noteAnchor}
        title={tr("Switch companion notes", "切换伴读笔记")}
        onClick={(e) =>
          anchorNote(noteAnchor ? null : atButton(e.currentTarget))
        }
      >
        <NotebookPen size={14} />
        {!companion && tr("Companion notes", "伴读笔记")}
        <ChevronDown size={13} />
      </button>
      {noteAnchor && (
        <Nearby
          menu
          anchor={noteAnchor}
          className="ex-project-list ex-note-list"
          label={tr("Companion notes", "伴读笔记")}
          close={() => anchorNote(null)}
        >
          {related.map((n) => (
            <button
              key={n.id}
              title={n.name}
              role="menuitemradio"
              aria-checked={companion?.id === n.id}
              onClick={() => chooseCompanion(n.id)}
            >
              <FileText size={14} />
              <span translate="no">{n.name}</span>
              {companion?.id === n.id && <Check size={14} />}
            </button>
          ))}
          <button
            role="menuitem"
            onClick={() => {
              anchorNote(null);
              act(() => newReaderNote());
            }}
          >
            <Plus size={14} />
            {tr("Write a linked note", "新建关联笔记")}
          </button>
          <button
            role="menuitem"
            data-companion-layout
            onClick={() => {
              anchorNote(null);
              state({ stackedNotes: !stackedNotes });
            }}
          >
            {stackedNotes ? <Columns2 size={14} /> : <Rows2 size={14} />}
            {stackedNotes
              ? tr("Show notes on the right", "将笔记放在右侧")
              : tr("Show notes below", "将笔记放在下方")}
          </button>
        </Nearby>
      )}
      {!companion && <span className="ex-spacer" />}
      <Icon data-new-companion title={newNote} onClick={() => act(() => newReaderNote())}>
        <Plus />
      </Icon>
      {companion && (
        <Icon
          data-open-main-note
          title={tr("Open note in main editor", "在主编辑区打开笔记")}
          onClick={() => openNote(companion.id)}
        >
          <ArrowUpRight />
        </Icon>
      )}
      <Icon
        title={tr("Close", "关闭")}
        onClick={() => panel("companion")}
      >
        <PanelRightClose />
      </Icon>
    </>
  );
  function renderNote(item: Row, paneId: string, close?: () => void) {
    const id = item.id;
    if (!sessions[id]) return null;
    const others = workspace.panes.filter((p) => pathFor(p) === id);
    const duplicate = others.length && others[0].id !== paneId;
    return (
      <NotePad
        key={id}
        id={id}
        ref={padFor(paneId)}
        session={sessions[id]}
        slot={duplicate ? paneId : ""}
        close={close}
        {...{ storage, base, view, reload, openSource, popup, changed }}
        anchor={
          anchor?.slot === paneId && anchor.id === id ? anchor.focus : null
        }
        companionTools={paneId === "companion" ? companionTools : null}
        menu={show}
        onLink={(href) => link(href, item)}
      />
    );
  }
  function tabTitle(path: string) {
    if (path.startsWith(folderPrefix)) {
      const n = catalog.find(path.slice(folderPrefix.length));
      return n ? catalog.name(n) : t("目录");
    }
    const item = by(idOf(path));
    return item?.refs ? item.name.split("/").pop() : item?.title || "…";
  }
  const selectedItem = by(selected);
  const selectedPath =
    selectedItem?.name ||
    (selectedItem?.local ? selectedItem.file : "") ||
    (selected.endsWith("/") && view.folders.includes(selected.slice(0, -1))
      ? selected
      : "");
  const folder = selectedPath.slice(0, selectedPath.lastIndexOf("/") + 1);
  const menuPath =
    menu?.item?.name ||
    (menu?.item?.local ? menu.item.file : "") ||
    menu?.parent?.replace(/\/$/, "") ||
    "";
  const sources = menu?.type === "sourceMenu" ? menu.sourceIds || [menu.item.id] : [];
  const [share] = shareActions(sources.map((id: string) => shareTarget(by(id))));
  const { titlePopup, editTitle, renameActions } = useNameEditor();
  const renameProject: RenameTitle = (anchor) => {
    editTitle({
      anchor,
      label: t("重命名项目"),
      value: view.title,
      path: view.path,
      save: async (title) => {
        await request({ op: "rename", title, rev: view.rev });
        await Promise.all([reload(), refreshShelf()]);
      },
    });
  };
  const projectControls = (
    <ProjectControls
      id={pid}
      title={view.title}
      label={tr("Switch exploration project", "切换探索项目")}
      icon={Compass}
      projects={shelf.items}
      rename={renameActions(renameProject)}
      select={(id) => {
        if (id !== pid) go(id);
      }}
      actions={[
        { id: "new", icon: Plus, label: tr("New exploration…", "新建探索项目…"), run: () => popup("project") },
        { id: "rename", icon: PenLine, label: t("重命名项目") + "…", run: renameProject },
        {
          id: "reveal",
          icon: FolderOpen,
          label: t("打开当前文件夹"),
          run: () => act(() => api(base + "/reveal", "PUT", { open_folder: true })),
        },
      ]}
      choosing={choosing}
      choose={openLocalFolder}
      hide={() => ui.focusPanels ? ui.revealPanel("directory", false) : state({ left: false, drawer: false })}
    >
      <ProjectLinks
        kind="exploration"
        owner={pid}
        navigate={(row) => {
          if (row.kind === "library-folder") openFolder(row);
          else open(row);
        }}
        onChanged={catalog.changed}
      />
    </ProjectControls>
  );
  function editorPane({ path, pane, close, active }: PaneProps) {
    if (path.startsWith(folderPrefix))
      return (
        <ProjectTable
          catalog={catalog}
          id={path.slice(folderPrefix.length)}
          close={close}
          open={(r) => openWork(r, false, pane.id)}
          side={(r) => openWork(r, true, pane.id)}
          navigate={open}
          ask={ask}
        />
      );
    const item = by(idOf(path));
    if (item?.refs) return renderNote(item, pane.id, close);
    if (item)
      return (
        <ExplorerReader
          key={item.id}
          src={item}
          close={close}
          {...{ base, excerpt, ask, act, link }}
          storage={pane.id === "0" ? storage : storage + ":pane:" + pane.id}
          focus={
            anchor?.id === item.id && (!anchor.slot || anchor.slot === pane.id)
              ? anchor.focus
              : null
          }
          active={active}
          context={Q}
        />
      );
    return (
      <>
        <PaneClose close={close} corner />
        <ThemeBackdrop />
        <div className="ex-empty">
          <Compass className="ex-compass" strokeWidth={1.35} />
          <h2>{view.title}</h2>
          <div className="ex-start">
            <button onClick={quick}>
              <StickyNote />
              {tr("Quick note", "随手记")}
              <kbd>⇧ ⌘ J</kbd>
            </button>
            <button onClick={() => popup("book")}>
              <Library />
              {book}
              <ChevronRight />
            </button>
            <button onClick={() => popup("new", null, folder)}>
              <FilePlus2 />
              {newNote}
              <ChevronRight />
            </button>
          </div>
        </div>
      </>
    );
  }
  // Keep the same reader track mounted when companion notes open or close.
  const readingPanes = [{
    id: "workspace",
    content: (
      <section className="ex-center">
        <ResearchTabs
          prepare={handoff.prepare}
          layout={{ ...workspace, tabs: stripTabs, sidebar: left }}
          update={setWorkspace}
          nameOf={tabTitle}
          shareTarget={(path) => shareTarget(by(idOf(path)))}
          chatFile={(path) => sendSources([by(idOf(path))])}
          iconOf={(path) =>
            by(idOf(path))?.format === "image" ? ImageIcon : undefined
          }
          revealLabel={t("在文件树中显示")}
          canReveal={(path) => !!by(idOf(path))}
          reveal={(path) => revealItem(by(idOf(path)), true)}
          showSidebar={() => ui.focusPanels ? ui.revealPanel("directory", true) : state({ left: true, drawer: true, side: "" })}
          actions={
            <>
              <Icon title={tr("Quick note", "随手记") + " ⇧⌘J"} onClick={quick}>
                <StickyNote />
              </Icon>
              <Icon
                title={addTitle}
                onClick={(e) => show("add", null, e, folder)}
              >
                <Plus />
              </Icon>
              {src && (
                <Icon
                  title={tr("Companion notes", "伴读笔记")}
                  pressed={side === "companion"}
                  onClick={() => panel("companion")}
                >
                  <NotebookPen />
                </Icon>
              )}
              {current && (
                <Icon
                  title={tr("Sources and links", "来源与关联")}
                  pressed={side === "sources"}
                  onClick={() => panel("sources")}
                >
                  <BookOpenText />
                </Icon>
              )}
            </>
          }
        />
        {error && (
          <button role="alert" onClick={() => E("")}>
            {error} ×
          </button>
        )}
        <WorkspacePanes
          chatFile={(path) => chatPath(by(idOf(path)))}
          chatWork={(path) => by(idOf(path))?.work}
          chatSource={(path) => {
            const item = by(idOf(path));
            return item && !item.work && !chatPath(item) ? item.id : undefined;
          }}
          themeFile={(path) => {
            const item = by(idOf(path));
            return chatPath(item) || item?.filename || item?.file || "";
          }}
          layout={workspace}
          update={setWorkspace}
          storageKey={key}
          dropType={itemMime}
          dropPath={(dt) => {
            const item = by(dt.getData(itemMime));
            if (item?.id.startsWith("disk:")) {
              return registerLocalFile(item)
                .then(pathOf)
                .catch((e) => {
                  report(e);
                  return undefined;
                });
            }
            return item ? pathOf(item) : undefined;
          }}
        >
          {editorPane}
        </WorkspacePanes>
      </section>
    ),
  }];
  if (src && side === "companion") {
    readingPanes.push({
      id: "companion",
      content: (
        <aside className="ex-side ex-companion" {...companionSurface}>
          {!companion && <div className="ex-strip">{companionTools}</div>}
          {companion ? (
            renderNote(companion, "companion")
          ) : (
            <div className="ex-scroll">
              {related.map((n) => (
                <button
                  key={n.id}
                  className="ex-row"
                  onClick={() => chooseCompanion(n.id)}
                >
                  <FileText />
                  <span>{n.name}</span>
                </button>
              ))}
              <button
                className="ex-muted"
                onClick={() => act(() => newReaderNote())}
              >
                <Plus size={14} />
                {tr("Write a linked note", "新建关联笔记")}
              </button>
            </div>
          )}
        </aside>
      ),
    });
  }
  const tasks = view.handoffs.slice().sort((a, b) => b.time - a.time);
  return (
    <div className="ex-desk" ref={desk}>
      {titlePopup}
      <AiPermissions
        {...permissions}
        manuscript={
          <label className="permission-row">
            <span>
              {view.restricted
                ? tr(
                    "This project uses its original restrictions",
                    "此项目沿用原有访问限制",
                  )
                : tr(
                    "Share exploration notes and sources with AI",
                    "允许 AI 访问此项目的笔记与资料",
                  )}
            </span>
            <input
              type="checkbox"
              checked={view.access && !view.restricted}
              disabled={view.restricted}
              onChange={() =>
                act(async () => {
                  await request({ op: "access", enabled: !view.access });
                  await reload();
                })
              }
            />
          </label>
        }
      />
      {[...noteIds].map((id) => (
        <NoteSession
          initial={handoff.initial(id)}
          read={read}
          key={id}
          {...{ id, view, base, storage, rev, changed, reload, publish }}
        />
      ))}
      <CatalogAction catalog={catalog} />
      <div className="ex-layout">
        {left && (
          <ExplorationTree
            projectControls={projectControls}
            renameRoot={renameProject}
            {...{
              storage,
              view,
              base,
              layout: revealAttachments ? { ...layout, showAttachments: true } : layout,
              state,
              folder,
              selected,
              selectedPath,
              beginFile,
              fileEdit,
              editFile,
              fileAction,
              activeNote: active?.id,
              reload,
              openItem,
              openFolder,
              show,
              popup,
              act,
              catalog,
              catalogId,
              narrow,
            }}
            select={S}

            extras={
              <>
                {!!view.legacy.length && (
                  <details>
                    <summary>
                      {tr("Earlier learning records", "以往学习记录")}
                    </summary>
                    {view.legacy.map((o) => (
                      <button
                        className="ex-row"
                        key={o.id}
                        onDoubleClick={() =>
                          o.id === pid ? popup("legacy", o) : open(o)
                        }
                        onKeyDown={(e) =>
                          e.key === "Enter" &&
                          (o.id === pid ? popup("legacy", o) : open(o))
                        }
                      >
                        <FileText />
                        <span>{o.title}</span>
                      </button>
                    ))}
                  </details>
                )}
                {!!tasks.length && (
                  <details>
                    <summary>{tr("Handoff drafts", "交接草案")}</summary>
                    {tasks.map((h) => (
                      <button
                        className="ex-row"
                        key={h.id}
                        title={h.file}
                        onClick={() => popup("deliver", h)}
                      >
                        <Send />
                        <span>
                          {short(h.title)} · {h.target}
                        </span>
                      </button>
                    ))}
                  </details>
                )}
              </>
            }
          />
        )}
        <ResizablePanes
          className="ex-reading-panes"
          tracks={readingPanes}
          storageKey={storage + (stackedNotes ? ":companion-heights" : ":companion-widths")}
          label={stackedNotes
            ? tr("Resize companion notes vertically", "调整伴读笔记高度")
            : tr("Resize companion notes horizontally", "调整伴读笔记宽度")}
          verticalStack={stackedNotes}
          wrap={false}
          minSize={stackedNotes ? 120 : 170}
        />
        {side === "sources" && current && (
          <aside className="ex-side ex-sources">
            <div className="ex-strip">
              <b>{tr("Sources and links", "来源与关联")}</b>
              <span className="ex-spacer" />
              <Icon
                title={tr("Close", "关闭")}
                onClick={() => panel("sources")}
              >
                <PanelRightClose />
              </Icon>
            </div>
            <div className="ex-scroll">
              {(note ? note.refs : [{ id: src.id }]).map((r, i) => {
                const s = by(r.id);
                if (!s) return null;
                return (
                  <section key={r.id}>
                    <button title={s.title} onClick={() => openSource(s.id)}>
                      {s.title}
                      <ArrowUpRight size={14} />
                    </button>
                    <small>
                      {info(s)} {r.location}
                    </small>
                    <small>
                      {s.format === "metadata"
                        ? tr("Bibliography only", "仅书目")
                        : s.format.toUpperCase()}{" "}
                      · {s.version?.slice(0, 12)}
                    </small>
                    {s.retrieved && (
                      <small>
                        {new Date(s.retrieved * 1000).toLocaleString()} ·{" "}
                        {s.sha?.slice(0, 12)}
                      </small>
                    )}
                    <button
                      className="ex-version"
                      onClick={() => popup("versions", s)}
                    >
                      {tr("Check versions", "核对版本")}
                    </button>
                    {note && (
                      <div className="ex-line">
                        {i > 0 && (
                          <button
                            onClick={() =>
                              act(async () => {
                                await request({
                                  op: "link",
                                  id: note.id,
                                  source: s.id,
                                  primary: true,
                                });
                                await reload();
                              })
                            }
                          >
                            {tr("Make primary", "设为主要")}
                          </button>
                        )}
                        <button
                          onClick={() =>
                            act(async () => {
                              await request({
                                op: "link",
                                id: note.id,
                                source: s.id,
                                unlink: true,
                              });
                              await reload();
                            })
                          }
                        >
                          {tr("Unlink", "解除关联")}
                        </button>
                      </div>
                    )}
                  </section>
                );
              })}
              {note && (
                <button
                  className="ex-muted"
                  onClick={() => popup("link", note)}
                >
                  <Paperclip size={14} />
                  {tr("Link source", "关联资料")}
                </button>
              )}
              <div className="ex-line">
                <b>{tr("Linked notes", "关联笔记")}</b>
                <button onClick={() => A(!all)}>
                  {all
                    ? tr("All projects", "全部项目")
                    : tr("This project", "当前项目")}
                  <ChevronDown size={12} />
                </button>
              </div>
              {backs.map((b) => (
                <button
                  key={b.id}
                  title={b.name}
                  className="ex-row"
                  onClick={() =>
                    b.project === pid ? openNote(b.id) : popup("linked", b)
                  }
                >
                  <FileText />
                  <span>{b.name}</span>
                </button>
              ))}
            </div>
          </aside>
        )}
      </div>
      {menu &&
        createPortal(
          <div
            className="ex-menu"
            style={{ left: menu.x, top: menu.y }}
            role="menu"
          >
            {menu.type === "add" ? (
              <>
                <button onClick={() => popup("new", null, menu.parent)}>
                  <FilePlus2 />
                  {newNote}
                </button>
                <button onClick={() => popup("book")}>
                  <Library />
                  {book}
                </button>
                <button onClick={() => popup("source")}>
                  <Paperclip />
                  {tr("Add source", "添加资料")}
                </button>
                <button onClick={() => popup("folder", null, menu.parent)}>
                  <FolderPlus />
                  {tr("New folder", "新建文件夹")}
                </button>
                <button onClick={() => popup("find")}>
                  <Search />
                  {find}
                </button>
              </>
            ) : (
              <>
                {!menuPath && sources.length < 2 &&
                  ["treeMenu", "sourceMenu"].includes(menu.type) && (
                    <>
                      <button
                        onClick={() => {
                          M(null);
                          openItem(menu.item);
                        }}
                      >
                        {t("打开")}
                      </button>
                      <button
                        onClick={() => {
                          M(null);
                          openItem(menu.item, true);
                        }}
                      >
                        {t("在新窗口打开")}
                      </button>
                      <hr />
                    </>
                  )}
                {sources.length > 0 && (
                  <button role="menuitem" onClick={() => { M(null); sendSources(sources.map(by)); }}>
                    {t("发送到 AI 对话")}
                  </button>
                )}
                {share && (
                  <button role="menuitem" onClick={() => { M(null); share.run(); }}>
                    {share.label}
                  </button>
                )}
                {menu.type === "sourceMenu" ? (
                  sources.length > 1 ? (share ? null : <button disabled>{t("请选择文件")}</button>) :
                  menu.item.local ? null : menu.item.file ? (
                    <>
                      <button
                        onClick={() => {
                          M(null);
                          act(() =>
                            api(base + "/reveal", "PUT", {
                              source: menu.item.id,
                            }),
                          );
                        }}
                      >
                        <FolderOpen />
                        {t("在文件夹中显示")}
                      </button>
                      <button
                        className="danger"
                        onClick={() => popup("trashAttachment", menu.item)}
                      >
                        <Trash2 />
                        {tr("Delete attachment…", "删除附件…")}
                      </button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => popup("versions", menu.item)}>
                        {tr("Check versions", "核对版本")}
                      </button>
                      <button onClick={() => popup("detachSource", menu.item)}>
                        <Unlink />
                        {tr("Remove from project…", "移除关联资料…")}
                      </button>
                    </>
                  )
                ) : (
                  <>
                    <button onClick={() => popup("move", menu.item)}>
                      <PenLine />
                      {tr("Move to project…", "移到其他项目…")}
                    </button>
                    <button
                      onClick={() =>
                        act(async () => {
                          M(null);
                          await request({
                            op: "lock",
                            id: menu.item.id,
                            locked: !menu.item.locked,
                          });
                          await reload();
                        })
                      }
                    >
                      <ShieldCheck />
                      {menu.item.locked
                        ? tr("Allow AI renaming", "允许 AI 改名")
                        : tr("Keep file name", "锁定文件名")}
                    </button>
                    <button onClick={() => popup("link", menu.item)}>
                      <Paperclip />
                      {tr("Link source", "关联资料")}
                    </button>
                    <button onClick={() => popup("deliver", menu.item)}>
                      <Send />
                      {tr("Prepare handoff", "准备交接")}
                    </button>
                    {layout.current === menu.item.id && (
                      <button onClick={() => popup("history", menu.item)}>
                        <History />
                        {tr("History", "历史版本")}
                      </button>
                    )}
                    <hr />
                    {[
                      ["unread", tr("Unread", "未读")],
                      ["read", tr("Read", "已读")],
                      ["question", tr("Open question", "仍有疑问")],
                    ].map(([k, t]) => (
                      <button
                        key={k}
                        onClick={() =>
                          act(async () => {
                            M(null);
                            await request({
                              op: "status",
                              id: menu.item.id,
                              status: k,
                            });
                            await reload();
                          })
                        }
                      >
                        {menu.item.status === k ? <Check /> : <span />}
                        {t}
                      </button>
                    ))}
                  </>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
      {dialog && (
        <Dialogs
          key={dialog.type}
          {...{
            dialog,
            detachSource,
            base,
            shelf,
            view,
            request,
            act,
            go,
            open,
            openSource,
            pad:
              dialog.item?.refs &&
              sessions[dialog.item.id] &&
              dialog.item.id !== active?.id
                ? { current: sessions[dialog.item.id] }
                : pad,
            reload,
            openNote,
          }}
          close={() => D(null)}
        />
      )}
    </div>
  );
}
