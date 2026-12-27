import { shareActions, type ShareTarget } from "./FileShare";
import React from "react";
import { BookOpen, Columns2, File, PanelLeftOpen, X } from "lucide-react";
import { t } from "./locale";
import { useDesk } from "./workspaceUI";
import { useTabGroups } from "./TabGroups";
import { FolderNameHint } from "./FolderNameHint";
import {
  closeTab,
  dockTab,
  editGroups,
  focusOrOpenFile,
  openFile,
  paperPrefix,
  folderPrefix,
  selectTab,
  type EditorTab,
  type Layout,
} from "./researchLayout";
import { useTabDrag, workspaceSelector } from "./useTabDrag";
import { captureSplits } from "./paneSplits";
import { copyAction, splitActions } from "./MenuOptions";
import { warmPdfDecoder } from "./useTabRead";

type Props = {
  layout: Layout;
  prepare?: (path: string) => void;
  chooseTab?: typeof selectTab;
  update: React.Dispatch<React.SetStateAction<Layout>>;
  nameOf: (path: string) => string;
  iconOf?: (path: string) => typeof File | undefined;
  reveal: (path: string) => void;
  shareTarget: (path: string) => ShareTarget | undefined;
  chatFiles?: (paths: string[]) => void;
  revealLabel?: string;
  canReveal?: (path: string) => boolean;
  showSidebar?: () => void;
  actions?: React.ReactNode;
  splitControl?: React.ReactNode;
};

export function ResearchTabs({
  layout,
  prepare,
  chooseTab = selectTab,
  update,
  nameOf,
  iconOf,
  reveal,
  revealLabel,
  shareTarget,
  chatFiles,
  showSidebar,
  canReveal = (path) => !path.startsWith(":"),
  actions,
  splitControl,
}: Props) {
  const ui = useDesk();
  const focusTreeHidden = ui.focusPanels && !ui.focusPanels.directory;
  const active = layout.panes[layout.active].tab;
  const [pending, indicate] = React.useOptimistic("");
  const strip = useTabGroups({
    tabs: layout.tabs,
    nameOf,
    groups: layout.groups,
    rail: layout.rail,
    active,
    submit: async (command) => {
      const id = command.op === "new_group" ? crypto.randomUUID() : undefined;
      update((old) => editGroups(old, { ...command, id }));
      return { created_group: id };
    },
    act: (run) => {
      void run();
    },
  });
  const grab = useTabDrag({
    stripRef: strip.stripRef,
    tabs: layout.tabs,
    panes: layout.panes,
    active: layout.panes[layout.active].id,
    tree: layout.splitTree,
    reorder: strip.reorder,
    moveGroup: strip.moveGroup,
    dock: (id, plan) => update((old) => dockTab(old, id, plan)),
  });
  const selected = layout.tabs.find((t) => t.id === active);
  function tabMenu(
    tab: EditorTab,
    button: HTMLButtonElement,
    point?: React.MouseEvent,
  ) {
    const rect = button.getBoundingClientRect();
    const selection = new Set(strip.selectedIds(tab.id));
    const paths = Array.from(new Set(layout.tabs
      .filter((entry) => selection.has(entry.id))
      .map((entry) => entry.path)));
    const sources = paths.map(shareTarget);
    const relative = sources.map(s => s && "path" in s ? s.path : s?.kind === "build" ? s.display : undefined);
    ui.setMenu({
      origin: button,
      x: point?.clientX ?? rect.left,
      y: point?.clientY ?? rect.bottom,
      actions: [
        {
          label: t("在新窗口打开"),
          navigation: true,
          run: () => update((old) => openFile(old, tab.path, true)),
        },
        splitActions((axis, before) => {
          const root = button.closest<HTMLElement>(workspaceSelector);
          const tree = layout.splitTree ?? (root && captureSplits(root,layout.panes.map(p => p.id)));
          update(old => openFile(!old.splitTree && tree && old.panes === layout.panes
            ? {...old,splitTree:tree} : old, tab.path, axis, before));
        }),
        ...(chatFiles || sources.every(s => s && ("path" in s || s.kind === "work" || (s.kind === "build" && s.display))) ? [{
          label: t("发送到 AI 对话"),
          run: () => {
            if (chatFiles) return chatFiles(paths);
            const works = sources.filter(s => s.kind === "work").map(s => s.id);
            const files = sources.flatMap(s => "path" in s ? [s.path] : s.kind === "build" && s.display ? [s.display] : []);
            ui.sendToChat({libraryWorks:works, projectPaths:files});
          },
        }] : []),
        ...shareActions(sources),
        copyAction(t("复制名称"), paths.map(nameOf).join("\n")),
        ...(relative.every(Boolean) ? [copyAction(t("复制相对路径"), relative.join("\n"))] : []),
        ...strip.actions(button, point, tab),
        ...(canReveal(tab.path)
          ? [
              {
                label: revealLabel || t("在文件树中显示"),
                run: () => reveal(tab.path),
              },
            ]
          : []),
        ...(layout.panes.length > 1 ? [{
          label:t("仅保留此窗口"), divider:true,
          run:() => update(old => {
            const shown = focusOrOpenFile(old,tab.path);
            return {...shown,panes:[shown.panes[shown.active]],active:0,splitTree:undefined};
          }),
        }] : []),
        {
          label: t("关闭文件"), divider:layout.panes.length === 1,
          run: () => update((old) => closeTab(old, tab.id)),
        },
      ],
    });
  }
  // Each button only needs its visual state. Delegate gestures through one
  // ref so dragging, groups and context actions see the latest committed layout.
  const gestures = {
    grab,
    tabMenu,
    close: (id: string) => update((old) => closeTab(old, id)),
    choose(e: React.MouseEvent, tab: EditorTab) {
      if (strip.select(e, tab.id)) return;
      const activate = () => {
        if (prepare && tab.id !== active && /\.pdf$/i.test(tab.path)) indicate(tab.id);
        prepare?.(tab.path);
        update((old) => chooseTab(old, tab.id));
        if (layout.sidebar && canReveal(tab.path)) reveal(tab.path);
      };
      if (prepare) React.startTransition(activate);
      else activate();
    },
  };
  const handlers = React.useRef(gestures);
  React.useLayoutEffect(() => {
    handlers.current = gestures;
  });
  const closeLabel = t("关闭文件");
  function entry(tab: EditorTab, color?: string) {
    const Icon =
      iconOf?.(tab.path) ??
      (tab.path.startsWith(paperPrefix) || tab.path.startsWith(folderPrefix)
        ? BookOpen
        : File);
    return (
      <TabButton
        key={tab.id}
        handlers={handlers}
        id={tab.id}
        path={tab.path}
        group={tab.group_id}
        color={color}
        active={active === tab.id}
        pending={pending === tab.id}
        picked={strip.chosen.includes(tab.id)}
        Icon={Icon}
        name={nameOf(tab.path)}
        closeLabel={closeLabel}
      />
    );
  }
  return (
    <div className="rs-tabs" onContextMenu={strip.context}>
      {(!layout.sidebar || focusTreeHidden) && (
        <button
          className="rs-icon"
          type="button"
          aria-label={t("展开目录")}
          title={t("展开目录")}
          onClick={() => {
            if (showSidebar) showSidebar();
            else if (ui.focusPanels) ui.revealPanel("directory", true);
            else if (!layout.sidebar) update((old) => ({ ...old, sidebar: true }));
          }}
        >
          <PanelLeftOpen size={15} />
        </button>
      )}
      <div className="rs-tab-scroll" role="tablist" ref={strip.stripRef}>
        {strip.render(entry, grab)}
        <FolderNameHint />
      </div>
      {strip.manager}
      {splitControl ?? (
        <button
          type="button"
          className="rs-icon"
          title={t("并排查看")}
          aria-label={t("并排查看")}
          disabled={!selected}
          onClick={() => update((old) => openFile(old, selected.path, true))}
        >
          <Columns2 size={15} />
        </button>
      )}
      {actions}
      {ui.focusActions}
      {strip.popup}
    </div>
  );
}

const TabButton = React.memo(function TabButton({
  handlers,
  id,
  path,
  group,
  color,
  active,
  pending,
  picked,
  Icon,
  name,
  closeLabel,
}: {
  handlers: React.RefObject<{
    grab: ReturnType<typeof useTabDrag>;
    tabMenu: (
      tab: EditorTab,
      button: HTMLButtonElement,
      point?: React.MouseEvent,
    ) => void;
    choose: (e: React.MouseEvent, tab: EditorTab) => void;
    close: (id: string) => void;
  }>;
  id: string;
  path: string;
  group?: string;
  color?: string;
  active: boolean;
  pending: boolean;
  picked: boolean;
  Icon: typeof File;
  name: string;
  closeLabel: string;
}) {
  const tab = { id, path, group_id: group, title: name };
  const warm = !active && /\.pdf$/i.test(path) ? () => warmPdfDecoder() : undefined;
  return (
    <div
      data-tab={id}
      data-pending={pending || undefined}
      data-picked={picked || undefined}
      data-group={group}
      data-group-color={color}
      data-name-row
      className={"rs-tab" + (active ? " active" : "")}
      onPointerDown={(e) => handlers.current.grab(e, id, name)}
      onContextMenu={(e) => {
        e.preventDefault();
        handlers.current.tabMenu(
          tab,
          e.currentTarget.querySelector("button"),
          e,
        );
      }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        aria-busy={pending || undefined}
        onPointerEnter={warm}
        onFocus={warm}
        aria-label={name}
        onClick={(e) => handlers.current.choose(e, tab)}
        onKeyDown={(e) => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault();
            handlers.current.tabMenu(tab, e.currentTarget);
          }
        }}
      >
        <Icon size={13} />
        <span data-folder-label>{name}</span>
      </button>
      <button
        type="button"
        className="rs-close-tab tab-dismiss"
        aria-label={closeLabel + " · " + name}
        title={closeLabel}
        onClick={() => handlers.current.close(id)}
      >
        <X size={11} />
      </button>
    </div>
  );
});
