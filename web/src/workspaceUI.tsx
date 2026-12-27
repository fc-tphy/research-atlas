import { linkAt, readableAddress } from "./linkTargets";
import { LinkNavigation, linkActions } from "./LinkMenu";
import { copyAction, moreActions, richFragment } from "./MenuOptions";
import { canStartDrag } from "./primaryDrag";
import { menuItems, moveInMenu, placeMenu } from "./menuInteraction";
import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { ChevronRight, PanelBottomClose, PanelBottomOpen } from "lucide-react";
import { t } from "./locale";
import type { Row } from "./shared";

export type Item = {
  id: string;
  kind?: string;
  title?: string;
  work?: string;
  version?: string;
  asset?: string;
  scope?: string;
  [key: string]: any;
};
export const panelTabs = {
  info: "文章信息",
  research: "研究卡",
  study: "学习卡",
  related: "文章关系",
  scores: "评分详情",
  annotations: "注释与批注",
  notes: "笔记",
} as const;
export type PanelTab = keyof typeof panelTabs;
type Pick = { ids: string[]; focus: string; anchor: string };
const empty: Pick = { ids: [], focus: "", anchor: "" };
export function stored<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function remember(key: string, value: any) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
// The owning tree is keyed by project. Restore before the first paint, even
// when the directory listing hasn't arrived yet. [] is a deliberate choice.
export function useTreePaths(key: string, initial: string[] = []) {
  const [paths, setPaths] = useState(() => {
    const saved = stored<unknown>(key, null);
    return new Set<string>(
      Array.isArray(saved) && saved.every((p) => typeof p === "string")
        ? saved
        : initial,
    );
  });
  useEffect(() => {
    remember(key, [...paths]);
  }, [key, paths]);
  return [paths, setPaths] as const;
}
export function contentLanguage(s = "") {
  s = s.slice(0, 1400);
  const han = s.match(/\p{Script=Han}/gu)?.length || 0;
  return han && han * 3 >= (s.match(/\p{L}/gu)?.length || 0)
    ? "zh-CN"
    : /[A-Za-z]/.test(s)
      ? "en"
      : undefined;
}
export type EntryAction = { label: string; navigation?:boolean; shortcut?:string; divider?:boolean; nativePaste?:boolean; browserUrl?:string; submenu?: boolean; disabled?: boolean; run?: () => void; preview?: (anchor: DOMRect, close: () => void) => React.ReactNode };
type Menu = {
  x: number;
  y: number;
  actions: EntryAction[];
  editor?: boolean;
  origin: HTMLElement;
};
type FocusPanel = "directory" | "assistant" | "details";

export function AiMark() {
  return (
    <span className="ai-mark" aria-hidden="true">
      AI
    </span>
  );
}

export function AssistantToggle({
  expanded,
  controls,
  onClick,
  onDragOver,
  onDrop,
}: {
  expanded: boolean;
  controls: string;
  onClick: () => void;
  onDragOver?: React.DragEventHandler<HTMLButtonElement>;
  onDrop?: React.DragEventHandler<HTMLButtonElement>;
}) {
  const label = t(expanded ? "收起助手" : "打开 AI 助手");
  return (
    <button
      type="button"
      className="assistant-toggle"
      aria-label={label}
      aria-controls={controls}
      aria-expanded={expanded}
      title={label}
      onClick={onClick}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <AiMark />
    </button>
  );
}

export function PanelSwitch({ controls, expanded, label, className, onClick, children, buttonRef }: {
  buttonRef?: React.Ref<HTMLButtonElement>;
  controls: string; expanded: boolean; label: string; className: string;
  onClick: () => void; children: React.ReactNode;
}) {
  return <button ref={buttonRef} type="button" className={"panel-switch " + className}
    aria-controls={controls} aria-expanded={expanded} aria-label={label} title={label}
    onClick={e => {
      if (e.detail !== 0) return onClick();
      // The reopen control can be mounted in a different toolbar.
      flushSync(onClick);
      const next = Array.from(document.querySelectorAll<HTMLButtonElement>(
        `button[aria-controls="${controls}"][aria-expanded="${!expanded}"]`,
      )).find(button => button.getClientRects().length);
      next?.focus({preventScroll: true});
    }}>{children}</button>;
}

export function DetailsToggle({ collapse = false }: { collapse?: boolean }) {
  const ui = useDesk();
  const button = useRef<HTMLButtonElement>(null);
  useDetailsReveal(button, !collapse && !ui.detailsOpen);
  if (ui.detailsOpen !== collapse) return null;
  return <PanelSwitch buttonRef={button} controls="workspace-details" expanded={collapse}
    label={t(collapse ? "收起详情面板" : "展开详情面板")}
    className={"edge-bottom " + (collapse ? "details-hide" : "details-reveal")}
    onClick={() => ui.showDetails(!collapse)}>
    {collapse ? <PanelBottomClose size={15} /> : <PanelBottomOpen size={15} />}
  </PanelSwitch>;
}

// Only track the bottom edge while a hidden details panel can be reopened.
function useDetailsReveal(ref: React.RefObject<HTMLButtonElement | null>, enabled: boolean) {
  useEffect(() => {
    const reveal = ref.current;
    if (!enabled || !reveal) return;
    const area = reveal.closest(".desk-center, .desk-ai") || reveal.closest(".shell")?.querySelector(":scope > main");
    let frame = 0;
    let pointer: { x: number; y: number } | null = null;
    function sync() {
      frame = 0;
      const rect = area?.getBoundingClientRect();
      reveal.toggleAttribute("data-near", !!(pointer && rect && pointer.x >= rect.left &&
        pointer.x <= rect.right && pointer.y >= rect.bottom - 64 && pointer.y <= rect.bottom));
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    function move(event: PointerEvent) {
      pointer =
        event.pointerType === "touch"
          ? null
          : { x: event.clientX, y: event.clientY };
      schedule();
    }
    function clear() {
      pointer = null;
      schedule();
    }
    function leave(event: PointerEvent) {
      if (!event.relatedTarget) clear();
    }
    document.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("pointerout", leave);
    window.addEventListener("blur", clear);
    window.addEventListener("resize", schedule);
    return () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerout", leave);
      window.removeEventListener("blur", clear);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [ref, enabled]);
}

export function useWorkbench(library: string, page: string, send: (clip: Row) => void) {
  const sendRef = useRef(send);
  sendRef.current = send;
  const sendToChat = React.useCallback((clip: Row) => sendRef.current(clip), []);
  const key = "atlas-workbench:" + library;
  const [revision, refresh] = useState(0),
    [menu, setMenu] = useState<Menu | null>(null);
  const [focusPanels, setFocusPanels] = useState<Partial<
    Record<FocusPanel, boolean>
  > | null>(null);
  function revealPanel(panel: FocusPanel, open: boolean) {
    setFocusPanels((current) => current && { ...current, [panel]: open });
  }
  const scopes = useRef(new Map<string, Pick>()),
    contexts = useRef(new Map<string, Item[]>()),
    documents = useRef(new Map<string, Item>());
  const defaults = {
    opened: undefined as boolean | undefined,
    height: 0,
    focusPdfToolsPinned: false,
    pdfPenColor: "#ecc64b",
    pdfToolbarItems: undefined as string[] | undefined,
    tabs: {} as Record<string, PanelTab>,
    scale: 100,
    aiWidth: 352,
    writingAiWidth: 352,
    editorSize: 14,
  };
  const settings = {
    ...defaults,
    ...stored<Partial<typeof defaults>>(key, {}),
  };
  const current = contexts.current.get(key + ":" + page) || [];
  const focused = page === "literature" && focusPanels != null;
  // Selecting an unselected row at drag start can auto-open the lower panel,
  // moving the chat composer out from under the pointer. Hold the current
  // geometry until the browser has delivered (or cancelled) the drop.
  const [dragDetails, holdDetails] = useState<boolean>();
  useEffect(() => {
    if (dragDetails === undefined) return;
    const release = () => holdDetails(undefined);
    const events = ["drop", "dragend", "blur", "pointerdown"];
    events.forEach((name) => window.addEventListener(name, release, true));
    return () => events.forEach((name) => window.removeEventListener(name, release, true));
  }, [dragDetails]);
  const detailsOpen = page === "literature" && (focused ? !!focusPanels.details : settings.opened ??
    dragDetails ?? (current.length === 1 && ["work", "asset"].includes(current[0].kind || "")));
  function showDetails(open: boolean) {
    if (focused) revealPanel("details", open);
    else change({ opened: open });
  }
  function change(patch: Partial<typeof settings>) {
    remember(key, { ...settings, ...stored(key, {}), ...patch });
    refresh((n) => n + 1);
  }
  function target(rows: Item[], module = page) {
    contexts.current.set(key + ":" + module, rows);
    refresh((n) => n + 1);
  }
  function documentTarget(row: Item, module = page) {
    documents.current.set(key + ":" + module, row);
    target([row], module);
  }
  function restoreDocument(row: Item, module = page, libraryKey = key) {
    const id = libraryKey + ":" + module;
    const prev = documents.current.get(id);
    if (
      prev?.id === row.id &&
      prev.asset === row.asset &&
      prev.version === row.version &&
      prev.scope === row.scope &&
      contexts.current.has(id) &&
      (!row.asset || contexts.current.get(id)?.[0]?.asset === row.asset)
    )
      return;
    documents.current.set(id, row);
    contexts.current.set(id, [row]);
    refresh((n) => n + 1);
  }
  function pick(scope: string, selection: Pick) {
    const id = key + ":" + page + ":" + scope;
    scopes.current.set(id, selection);
    if (scope.startsWith("catalog:")) remember(id + ":selection", selection);
    refresh((n) => n + 1);
  }
  function getPick(scope: string) {
    const id = key + ":" + page + ":" + scope;
    return (
      scopes.current.get(id) ||
      (scope.startsWith("catalog:")
        ? stored<Pick>(id + ":selection", empty)
        : empty)
    );
  }
  function tab(id: PanelTab) {
    if (focusPanels && page === "literature") {
      revealPanel("details", true);
      change({ tabs: { ...settings.tabs, [page]: id } });
    } else change({ opened: true, tabs: { ...settings.tabs, [page]: id } });
  }
  return {
    key,
    library,
    page,
    revision,
    settings,
    detailsOpen,
    holdDetails,
    showDetails,
    focusPanels,
    focusActions: null as React.ReactNode,
    setFocusPanels,
    revealPanel,
    change,
    current,
    target,
    documentTarget,
    restoreDocument,
    documents,
    tab,
    getPick,
    pick,
    menu,
    setMenu,
    sendToChat,
  };
}
type Workbench = ReturnType<typeof useWorkbench>;
export const WorkbenchContext = createContext<Workbench>(null!);
export function useDesk() {
  return useContext(WorkbenchContext);
}
export function remoteFileClip(remote: string, path: string | string[]) {
  // The remote tool re-checks the live SSH grant. Never resolve a server path
  // under the user's local project, even when the two folders look identical.
  const paths = Array.isArray(path) ? path : [path];
  return {text: paths.map(file => "Remote SSH · " + remote + " · " + file).join("\n") + "\n" +
    "Use read_workspace_record with current-screen:ssh to read " +
    (paths.length > 1 ? "these files" : "this file") + " on the shared server.",
    consent: true, label: paths.join(", ")};
}

export function fileChatAction(desk: Workbench, origin: HTMLElement, quote: string | (() => string) = ""): EntryAction | undefined {
  const pane = origin.closest<HTMLElement>("[data-chat-path],[data-chat-work],[data-chat-source]");
  const path = pane?.dataset.chatPath;
  const work = pane?.dataset.chatWork;
  const source = pane?.dataset.chatSource;
  const remote = pane?.dataset.chatRemote;
  if (!desk?.sendToChat || (!work && !path && !quote && !source)) return;
  return {
    label: t("发送到 AI 对话"),
    disabled: remote === "disabled",
    run: () => {
      if (quote) desk.sendToChat({
        text: (path ? (remote ? "Remote SSH · " + remote + " · " : "") + path + "\n" : "") + (typeof quote === "function" ? quote() : quote),
        consent: true,
      });
      else if (work) desk.sendToChat({libraryWorks:[work]});
      else if (source) desk.sendToChat({text:"Explore · read_atlas source "+source,consent:true});
      else if (remote) desk.sendToChat(remoteFileClip(remote, path));
      else desk.sendToChat({projectPaths:[path]});
    },
  };
}

export function selectedText(origin: HTMLElement) {
  const s = window.getSelection();
  return s && !s.isCollapsed && origin.contains(s.anchorNode) && origin.contains(s.focusNode)
    ? s.toString() : "";
}

export function ContextMenu() {
  const { menu, setMenu, sendToChat } = useDesk();
  useEffect(() => {
    function onLink(event: MouseEvent) {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const link = linkAt(event.target);
      const origin = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!origin && !event.target.closest("button,input,textarea,[contenteditable=true],.cm-editor,[role=menu]")) {
        const part = richFragment(event.target);
        if (!part || window.getSelection()?.toString()) return;
        event.preventDefault();
        const actions = [copyAction(part.label, part.text)];
        if (sendToChat) actions.push({label:t("发送到 AI 对话"),run:()=>sendToChat({text:part.text,consent:true})});
        setMenu({origin:event.target as HTMLElement,x:event.clientX,y:event.clientY,actions});
        return;
      }
      if (!link || !origin) return;
      event.preventDefault();
      const selected = selectedText(origin);
      const actions: EntryAction[] = [];
      if (sendToChat) actions.push({label:t("发送到 AI 对话"), run:() => sendToChat({text:selected || readableAddress(link), consent:true})});
      if (selected) actions.push({label:t("复制"), run:() => void navigator.clipboard.writeText(selected)});
      setMenu({origin, x:event.clientX, y:event.clientY, actions:linkActions(link,actions)});
    }
    document.addEventListener("contextmenu", onLink);
    return () => document.removeEventListener("contextmenu", onLink);
  }, [setMenu, sendToChat]);
  const ref = useRef<HTMLDivElement>(null);
  type Preview = { action: EntryAction; rect: DOMRect };
  const [preview, showPreview] = useState<Preview | null>(null);
  const [detached, detach] = useState<(Preview & {key:number})[]>([]);
  const nextWindow = useRef(0);
  React.useLayoutEffect(() => {
    if (!menu) return;
    const node = ref.current!;
    const release = placeMenu(node, menu.x, menu.y, menu.origin);
    // Moving focus out of an editor can collapse its native selection.
    if (!menu.editor) menuItems(node)[0]?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => {
      if (!node.contains(e.target as Node) && !(e.target as Element).closest("[data-citation-popover]")) setMenu(null);
    };
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") {
        if (e.key === "Escape") e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === "Escape" && node.querySelector(':scope > [role=menu]')?.contains(e.target as Node)) {
          node.querySelector<HTMLButtonElement>(":scope > [aria-expanded=true]")?.focus();
          showPreview(null);
          return;
        }
        setMenu(null);
        menu.origin?.focus({ preventScroll: true });
      } else if (menu.editor && !node.contains(e.target as Node) && !e.altKey && !e.ctrlKey && !e.metaKey &&
        ["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const items = menuItems(node);
        items[e.key === "ArrowUp" || e.key === "End" ? items.length - 1 : 0]?.focus();
      }
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", close, true);
    return () => {
      release();
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", close, true);
    };
  }, [menu]);
  // A hover preview follows its menu until the user interacts with it.
  // Keep the same mounted window (including its drag state) when the menu closes.
  const current = preview && menu?.actions.includes(preview.action) ? preview : null;
  const hover = current && !current.action.submenu ? current : null;
  const windows = hover ? [...detached, {...hover, key:nextWindow.current}] : detached;
  return <>
    <LinkNavigation />
    {windows.map(popup => {
      function keep() {
        if (popup.key !== nextWindow.current) return;
        nextWindow.current++;
        detach([...detached, popup]);
        setMenu(null);
        showPreview(null);
      }
      const close = () => {
        if (popup.key !== nextWindow.current) detach(items => items.filter(item => item !== popup));
        else { setMenu(null); showPreview(null); }
      };
      return <div key={popup.key} style={{display:"contents"}}
        onPointerDownCapture={keep} onClickCapture={keep}>
        {popup.action.preview?.(popup.rect, close)}
      </div>;
    })}
    {menu && createPortal(
    <div
      ref={ref}
      role="menu"
      className={menu.editor ? "resource-menu editor-menu" : "resource-menu"}
      data-atlas-menu={menu.origin?.closest<HTMLElement>("main[data-page]")?.dataset.page}
      data-atlas-menu-project={menu.origin?.closest<HTMLElement>("main[data-page]")?.dataset.atlasProject}
      onKeyDown={(e) => {
        const target = e.target as HTMLElement;
        const list = target.closest<HTMLElement>('[role=menu]') || ref.current!;
        if (e.key==="ArrowRight" && target.getAttribute("aria-haspopup")==="menu"){
          e.preventDefault();
          if (target.getAttribute("aria-expanded") !== "true") {
            const item = menu.actions[Number(target.dataset.index)];
            if (item) flushSync(() => showPreview({action:item, rect:target.getBoundingClientRect()}));
          }
          ref.current!.querySelector<HTMLButtonElement>(":scope > [role=menu] button:enabled")?.focus();
          return;
        }
        if (e.key==="ArrowLeft" && list!==ref.current){
          e.preventDefault();
          ref.current!.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
          showPreview(null);
          return;
        }
        moveInMenu(list, e.nativeEvent);
      }}
    >
      {menu.actions.map((a,i) => (
        <button
          key={a.label}
          data-index={i}
          data-atlas-navigation={a.navigation || undefined}
          data-atlas-web-url={a.browserUrl}
          data-editor-paste={a.nativePaste || undefined}
          data-divider={a.divider || undefined}
          role="menuitem"
          disabled={a.disabled}
          aria-haspopup={a.submenu ? "menu" : undefined}
          aria-expanded={a.submenu ? preview?.action===a : undefined}
          onPointerEnter={e => showPreview(a.preview ? {action:a, rect:e.currentTarget.getBoundingClientRect()} : null)}
          onFocus={e => showPreview(a.preview ? {action:a, rect:e.currentTarget.getBoundingClientRect()} : null)}
          onClick={e => {
            if (a.preview) showPreview({action:a, rect:e.currentTarget.getBoundingClientRect()});
            else { setMenu(null); a.run?.(); }
          }}
        >
          {a.label}{a.shortcut && <kbd aria-hidden="true">{a.shortcut}</kbd>}{a.submenu && <ChevronRight size={13} aria-hidden="true"/>}
        </button>
      ))}
      {current?.action.submenu && current.action.preview?.(current.rect, () => { setMenu(null); if(menu.editor) menu.origin.focus({preventScroll:true}); })}
    </div>,
    document.body,
  )}
  </>;
}

interface ListOptions {
  scope: string;
  allKey?: string;
  order?: string[];
  rows: Item[];
  open: (item: Item) => void;
  toTarget?: (item: Item) => Item;
  onSelect?: (rows: Item[]) => void;
  onWorkDrag?: (data: DataTransfer, ids: string[]) => void;
  local?: boolean;
  all?: () => Promise<Item[]>;
  actions?: (row: Item, selection: Item[]) => EntryAction[];
}
export function useResourceList({
  scope,
  rows,
  open,
  order,
  allKey,
  toTarget = (r) => r,
  onSelect,
  onWorkDrag,
  local,
  all,
  actions,
}: ListOptions) {
  const ui = useDesk(),
    state = ui.getPick(scope),
    generation = useRef(0),
    scopeRef = useRef(scope + allKey);
  const bank = useRef(new Map<string, Item>()),
    clicked = useRef(""),
    dragged = useRef(false);
  if (scopeRef.current !== scope + allKey) {
    scopeRef.current = scope + allKey;
    generation.current++;
    clicked.current = "";
  }
  for (const row of rows) bank.current.set(row.id, row);
  const items = (ids: string[]) =>
    ids.map((id) => bank.current.get(id) || { id, kind: "work" });
  function commit(ids: string[], focus: string, anchor: string) {
    generation.current++;
    const selected = items(ids);
    ui.pick(scope, { ids, focus, anchor });
    if (!local) ui.target(selected.map(toTarget));
    onSelect?.(selected);
  }
  function choose(row: Item, mod = false, range = false) {
    let ids = [row.id],
      anchor = row.id;
    if (range && state.anchor) {
      const ordered = order || rows.map((r) => r.id),
        a = ordered.indexOf(state.anchor),
        b = ordered.indexOf(row.id);
      if (a >= 0 && b >= 0) {
        const span = ordered.slice(Math.min(a, b), Math.max(a, b) + 1);
        ids = mod ? [...new Set([...state.ids, ...span])] : span;
        anchor = state.anchor;
      }
    } else if (mod)
      ids = state.ids.includes(row.id)
        ? state.ids.filter((x) => x !== row.id)
        : [...state.ids, row.id];
    commit(ids, row.id, anchor);
  }
  function showMenu(row: Item, el: HTMLElement, x?: number, y?: number) {
    const selected = state.ids.includes(row.id) ? items(state.ids) : [row];
    if (!state.ids.includes(row.id)) choose(row);
    const commands = actions?.(row, selected) || [];
    const box = el.getBoundingClientRect();
    ui.setMenu({
      origin: el,
      x: x ?? box.left,
      y: y ?? box.bottom,
      actions: [
        { label: t("打开"), navigation: true, run: () => open(row) },
        ...commands.filter(action => action.navigation),
        ...(!local && ui.page === "literature"
          ? toTarget(row).kind === "work" ? [
              moreActions(t("查看详情"), (["info","notes","annotations","scores"] as const).map(tab => ({
                label:t(panelTabs[tab]),
                run:() => { ui.target([toTarget(row)]); ui.tab(tab); },
              }))),
            ] : [
              {
                label: t("查看详情"),
                run: () => {
                  ui.target([toTarget(row)]);
                  ui.tab("info");
                },
              },
            ]
          : []),
        ...commands.filter(action => !action.navigation),
      ],
    });
  }
  function nested(e: React.SyntheticEvent<HTMLElement>) {
    const control = (e.target as Element).closest?.(
      "button,a,input,select,textarea,[contenteditable=true],[data-row-action]",
    );
    return (
      !!control &&
      control !== e.currentTarget &&
      e.currentTarget.contains(control)
    );
  }
  function props(
    row: Item,
    role = "option",
  ): React.HTMLAttributes<HTMLElement> & Record<string, any> {
    const id = row.id;
    return {
      role,
      "aria-selected": state.ids.includes(id),
      "aria-label": row.title,
      "data-resource-id": id,
      tabIndex:
        id ===
        (rows.some((x) => x.id === state.focus) ? state.focus : rows[0]?.id)
          ? 0
          : -1,
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        if (nested(e) || dragged.current || e.button !== 0 || e.detail > 1)
          return;
        clicked.current = id;
        dragged.current = false;
        e.currentTarget.focus({ preventScroll: true });
        choose(row, e.ctrlKey || e.metaKey, e.shiftKey);
      },
      onDoubleClick: (e: React.MouseEvent<HTMLElement>) => {
        if (
          nested(e) ||
          dragged.current ||
          clicked.current !== id ||
          e.ctrlKey ||
          e.metaKey ||
          e.shiftKey ||
          e.altKey
        )
          return;
        e.preventDefault();
        clicked.current = "";
        open(row);
      },
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        if (e.button === 0) dragged.current = false;
      },
      onMouseDown: (e: React.MouseEvent<HTMLElement>) => {
        if (!nested(e) && (e.shiftKey || e.detail > 1)) e.preventDefault();
      },
      onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
        if (!nested(e)) {
          e.preventDefault();
          showMenu(row, e.currentTarget, e.clientX, e.clientY);
        }
      },
      onKeyDown: async (e: React.KeyboardEvent<HTMLElement>) => {
        if (
          nested(e) ||
          e.nativeEvent.isComposing ||
          e.keyCode === 229 ||
          ui.menu
        )
          return;
        if (e.key === "Escape" && e.currentTarget.closest("[role=dialog]"))
          return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === "a") {
          e.preventDefault();
          e.stopPropagation();
          if (order) {
            commit(order.slice(), id, state.anchor || id);
            return;
          }
          const n = ++generation.current;
          const candidates = all ? await all() : rows;
          if (n !== generation.current) return;
          for (const r of candidates) bank.current.set(r.id, r);
          commit(
            candidates.map((r) => r.id),
            id,
            state.anchor || id,
          );
          return;
        }
        if (
          ![
            "ArrowUp",
            "ArrowDown",
            "Home",
            "End",
            " ",
            "Enter",
            "Escape",
            "ContextMenu",
            "F10",
          ].includes(e.key)
        )
          return;
        if (e.key === "F10" && !e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Enter") {
          if (!e.repeat && !e.shiftKey && !mod) open(row);
          return;
        }
        if (e.key === " ") {
          if (!e.repeat) choose(row, true, e.shiftKey);
          return;
        }
        if (e.key === "Escape") {
          commit([], id, "");
          return;
        }
        if (e.key === "ContextMenu" || e.key === "F10") {
          showMenu(row, e.currentTarget);
          return;
        }
        const pos = rows.findIndex((r) => r.id === id);
        const next =
          rows[
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? rows.length - 1
                : Math.max(
                    0,
                    Math.min(
                      rows.length - 1,
                      pos + (e.key === "ArrowDown" ? 1 : -1),
                    ),
                  )
          ];
        if (next) {
          const list = e.currentTarget.closest("[data-resource-list]");
          list
            ?.querySelector<HTMLElement>(
              '[data-resource-id="' + CSS.escape(next.id) + '"]',
            )
            ?.focus();
          choose(next, mod && e.shiftKey, e.shiftKey);
        }
      },
      onDragStart: (e: React.DragEvent<HTMLElement>) => {
        if (nested(e)) return;
        dragged.current = true;
        clicked.current = "";
        const selected = state.ids.includes(id) ? items(state.ids) : [row];
        if (!state.ids.includes(id)) {
          if (onWorkDrag && !local && ui.page === "literature" && ui.settings.opened == null && !ui.focusPanels)
            ui.holdDetails(ui.detailsOpen);
          choose(row);
        }
        const works = selected
          .map(toTarget)
          .filter((r) => r.kind === "work")
          .map((r) => r.id);
        if (works.length) {
          e.dataTransfer.setData(
            "application/x-atlas-works",
            JSON.stringify([...new Set(works)]),
          );
          e.dataTransfer.setData("application/x-atlas-work", works[0]);
          onWorkDrag?.(e.dataTransfer, works);
        }
      },
    };
  }
  return {
    state,
    props,
    choose,
    commit,
    items,
    showMenu,
    listProps: { "data-resource-list": scope, "aria-multiselectable": true },
  };
}

export function ResourceCollection({
  rows,
  open,
  scope,
  render,
  toTarget,
  local = false,
  actions,
  onSelect,
  className = "",
}: any) {
  const uid = useId();
  const list = useResourceList({
    scope: scope || uid,
    rows,
    open,
    local,
    toTarget,
    actions,
    onSelect,
  });
  const focused = rows.find((r) => r.id === list.state.focus);
  return (
    <div className={"resource-collection selectable-collection " + className}>
      <div {...list.listProps} role="listbox" aria-label={t("资源条目")}>
        {rows.map((r) => (
          <div key={r.id} {...list.props(r)} className="resource-entry">
            {render(r)}
          </div>
        ))}
      </div>
      {focused && list.state.ids.length > 0 && (
        <div className="resource-commands">
          <span>{t("已选 {n} 项", { n: list.state.ids.length })}</span>
          <button onClick={(e) => list.showMenu(focused, e.currentTarget)}>
            {t("条目操作")} …
          </button>
        </div>
      )}
    </div>
  );
}

type DockSide = "left" | "right" | "module-ai";

// The library nests its AI panel inside the remaining document area.
// Other workspaces dock it in the shell grid, or over the document on small screens.
export function DockDivider({ side, width, save }: {
  side: DockSide;
  width: number;
  save: (px: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cancel = useRef<() => void>(null);
  const moduleDock = side === "module-ai", left = side === "left";
  const min = left ? 150 : 240, initial = left ? 224 : 352;
  const variable = "--" + side + "-width";
  const [limit, setLimit] = useState(Math.max(min, width));
  const bound = (size: number) => Math.max(min, Math.min(limit, Math.round(size)));

  React.useLayoutEffect(() => {
    const handle = ref.current!;
    const frame = moduleDock ? handle.closest<HTMLElement>(".shell")! : handle.parentElement!;
    const rail = moduleDock && frame.querySelector<HTMLElement>(":scope > .sidebar");
    const main = moduleDock && frame.querySelector<HTMLElement>(":scope > main");
    const measure = () => {
      const box = frame.getBoundingClientRect();
      const room = main ? box.right - main.getBoundingClientRect().left : box.width;
      // Keep a readable document alongside the dock. In overlay mode leave
      // just enough of the document visible to grab the edge again.
      const reserve = moduleDock ? (matchMedia("(max-width: 900px)").matches ? 32 : 420) : 304;
      const max = Math.max(min, Math.floor(left ? Math.min(650, room * .38) : room - reserve));
      setLimit(max);
      frame.style.setProperty("--" + side + "-limit", max + "px");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    if (rail) observer.observe(rail);
    return () => {
      observer.disconnect();
      cancel.current?.();
      frame.style.removeProperty("--" + side + "-limit");
    };
  }, [side]);

  function actual(handle: HTMLElement) {
    const panel = moduleDock ? handle.parentElement : left ? handle.previousElementSibling : handle.nextElementSibling;
    return panel?.getBoundingClientRect().width || bound(width);
  }

  function drag(e: React.PointerEvent<HTMLDivElement>) {
    if (!canStartDrag(e) || cancel.current) return;
    e.preventDefault();
    const handle = e.currentTarget, id = e.pointerId, startX = e.clientX;
    const host = handle.closest<HTMLElement>(moduleDock ? ".shell" : ".literature-desk")!;
    const previous = host.style.getPropertyValue(variable);
    // A smaller window can display less than the saved width. Begin at the
    // visible edge so even the first pixel of a reverse drag moves the panel.
    const start = actual(handle);
    handle.focus({ preventScroll: true });
    if (e.nativeEvent.isTrusted) handle.setPointerCapture(id);
    const events = new AbortController();
    const move = (event: PointerEvent) => {
      if (event.pointerId !== id) return;
      const px = bound(start + (event.clientX - startX) * (left ? 1 : -1));
      host.style.setProperty(variable, px + "px");
    };
    const finish = (event?: PointerEvent) => {
      if (event && event.pointerId !== id) return;
      events.abort();
      cancel.current = null;
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      if (event?.type === "pointerup" && handle.isConnected) {
        move(event);
        const next = Math.round(actual(handle));
        if (next !== Math.round(start) && next >= min) {
          host.style.setProperty(variable, next + "px");
          save(next);
          return;
        }
      }
      host.style.setProperty(variable, previous);
    };
    const options = { signal: events.signal, capture: true };
    cancel.current = () => finish();
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", finish, options);
    window.addEventListener("blur", cancel.current, { signal: events.signal });
    handle.addEventListener("lostpointercapture", finish, options);
  }

  return (
    <div ref={ref} tabIndex={0} role="separator" aria-orientation="vertical"
      className={moduleDock ? "module-divider" : "desk-divider"}
      data-side={moduleDock ? undefined : side}
      aria-label={t(left ? "调整面板宽度" : "调整助手宽度")}
      aria-valuenow={bound(width)} aria-valuemin={min} aria-valuemax={limit}
      onDoubleClick={() => save(initial)}
      onKeyDown={(e) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const delta = (e.key === "ArrowRight" ? 16 : -16) * (left ? 1 : -1);
        save(e.key === "Home" ? min : e.key === "End" ? limit : bound(actual(e.currentTarget) + delta));
      }}
      onPointerDown={drag}
    />
  );
}

export function AssistantDivider({ writing = false }: { writing?: boolean } = {}) {
  const ui = useDesk();
  return <DockDivider side="module-ai"
    width={(writing ? ui.settings.writingAiWidth : ui.settings.aiWidth) || 352}
    save={value => ui.change(writing ? { writingAiWidth: value } : { aiWidth: value })} />;
}
