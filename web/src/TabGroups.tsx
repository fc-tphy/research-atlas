import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Plus, MoreHorizontal } from "lucide-react";
import type { Row } from "./shared";
import { useDesk, type EntryAction } from "./workspaceUI";
import { ReadingGroups, type GroupAnchor } from "./ReadingGroups";
import { arrangeGroup, arrangeStrip, nextColor, tabBlocks } from "./tabStrip";
import { t } from "./locale";

type Point = { clientX: number; clientY: number };
type Grab = (
  e: React.PointerEvent<HTMLElement>,
  id: string,
  title: string,
) => void;
type Props = {
  groups: Row[];
  tabs: Row[];
  nameOf?: (path: string) => string;
  rail?: string[];
  active?: string;
  submit: (p: Row) => Promise<Row>;
  act: (run: () => Promise<void>) => void;
  drop?: (e: React.DragEvent, group: string) => void;
  hovering?: string;
};

function GroupChoices({
  rect,
  groups,
  create,
  add,
  close,
}: {
  rect: DOMRect;
  groups: Row[];
  create: () => void;
  add: (group: string) => void;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const left =
      rect.right + el.offsetWidth + 6 < innerWidth
        ? rect.right - 1
        : rect.left - el.offsetWidth + 1;
    el.style.left =
      Math.max(6, Math.min(left, innerWidth - el.offsetWidth - 6)) + "px";
    el.style.top =
      Math.max(6, Math.min(rect.top - 4, innerHeight - el.offsetHeight - 6)) +
      "px";
  }, [rect]);
  return (
    <div
      ref={ref}
      className="resource-menu group-choices"
      role="menu"
      aria-label={t("添加到标签组")}
    >
      <button
        role="menuitem"
        onClick={() => {
          close();
          create();
        }}
      >
        <Plus size={14} />
        {t("新建标签组…")}
      </button>
      {groups.map((g) => (
        <button
          role="menuitem"
          key={g.id}
          onClick={() => {
            close();
            add(g.id);
          }}
        >
          <i data-group-color={g.color} />
          <span>{g.title || t("未命名组")}</span>
        </button>
      ))}
    </div>
  );
}

// One interaction layer for the SQLite reader and the three file workspaces.
// Only tab identities cross this boundary. Panes, documents and drafts stay put.
export function useTabGroups({
  groups,
  tabs,
  nameOf,
  rail,
  active,
  submit,
  act,
  drop,
  hovering,
}: Props) {
  const ui = useDesk();
  const [anchor, setAnchor] = useState<GroupAnchor | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const pivot = useRef("");
  const blocks = useMemo(
    () => tabBlocks(tabs, groups, rail),
    [tabs, groups, rail],
  );
  const visible = useMemo(
    () => blocks.flatMap((b) => b.group?.collapsed ? [] : b.tabs.map((tab) => tab.id)),
    [blocks],
  );
  // Keep the current tab (or its folded group) in view when the rail narrows.
  // Avoid scrolling the surrounding workspace or resetting manual horizontal
  // scrolling on unrelated updates such as a reader position save.
  const stripRef = useRef<HTMLDivElement>(null);
  const activeIndex = visible.indexOf(active);
  useLayoutEffect(() => {
    const el = stripRef.current;
    const tab = el?.querySelector<HTMLElement>(
      '.catalog-tab.current, .read-tab.current, .rs-tab.active, .atlas-group[data-current="true"]',
    );
    if (!el || !tab) return;
    const show = () => {
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return;
      const rect = tab.getBoundingClientRect();
      const view = el.getBoundingClientRect();
      if (rect.right > view.right)
        el.scrollLeft += Math.ceil(rect.right - view.right);
      else if (rect.left < view.left)
        el.scrollLeft -= Math.ceil(view.left - rect.left);
    };
    show();
    const observer = new ResizeObserver(show);
    observer.observe(el);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [active, activeIndex, visible.length, blocks.length]);
  const chosen = useMemo(() => {
    if (!selection.length) return [];
    const selected = new Set(selection);
    return visible.filter((id) => selected.has(id));
  }, [visible, selection]);
  useEffect(() => {
    if (!selection.length) return;
    const reset = (e: PointerEvent) => {
      if (!(e.target as Element).closest(".rs-tab,.read-tab,.resource-menu"))
        setSelection([]);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelection([]);
    };
    window.addEventListener("pointerdown", reset, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", reset, true);
      window.removeEventListener("keydown", escape);
    };
  }, [selection]);
  function select(e: React.MouseEvent, id: string) {
    const start = visible.indexOf(
      visible.includes(pivot.current) ? pivot.current : active,
    );
    if (e.shiftKey && start >= 0) {
      const end = visible.indexOf(id);
      setSelection(
        visible.slice(Math.min(start, end), Math.max(start, end) + 1),
      );
      return true;
    }
    if (e.metaKey || e.ctrlKey) {
      const old = chosen.length
        ? chosen
        : visible.includes(active)
          ? [active]
          : [];
      setSelection(
        old.includes(id) ? old.filter((i) => i !== id) : [...old, id],
      );
      pivot.current = id;
      return true;
    }
    pivot.current = id;
    if (selection.length) setSelection([]);
    return false;
  }
  function open(button: HTMLElement, point?: Point, group?: string) {
    const rect = button.getBoundingClientRect();
    setAnchor({
      button,
      dx: point ? point.clientX - rect.left : 0,
      dy: point ? point.clientY - rect.top : rect.height,
      group,
    });
  }
  function run(command?: Row) {
    if (!command) return;
    act(async () => {
      await submit(command);
    });
  }
  const moving = (id: string) => (chosen.includes(id) ? chosen : [id]);
  function reorder(
    id: string,
    group?: string,
    target?: string,
    after?: boolean,
  ) {
    run(arrangeStrip(blocks, moving(id), group, target, after));
    setSelection([]);
  }
  function moveGroup(id: string, target: string, after: boolean) {
    run(arrangeGroup(blocks, id, target, after));
  }
  function actions(
    origin: HTMLElement,
    point?: Point,
    tab?: Row,
  ): EntryAction[] {
    const ids = tab ? moving(tab.id) : [];
    if (!tab || !chosen.includes(tab.id)) setSelection([]);
    const current = groups.find((g) => g.id === tab?.group_id);
    const available = groups.filter(
      (g) =>
        !g.closed &&
        tabs.some((t) => ids.includes(t.id) && t.group_id !== g.id),
    );
    const create = () => {
      const rail =
        origin.closest<HTMLElement>(".rs-tab-scroll,.tab-strip") || origin;
      const rect = origin.getBoundingClientRect();
      const at = point || { clientX: rect.left, clientY: rect.bottom };
      act(async () => {
        const result = await submit({
          op: "new_group",
          title: "",
          color: nextColor(groups),
          tabs: ids,
        });
        setSelection([]);
        if (rail.isConnected) open(rail, at, result.created_group);
      });
    };
    const entries: EntryAction[] = [];
    if (available.length) {
      entries.push({
        label: t("添加到标签组"),
        submenu: true,
        preview: (rect, close) => (
          <GroupChoices
            rect={rect}
            groups={available}
            create={create}
            add={(group) => reorder(tab.id, group)}
            close={close}
          />
        ),
      });
    } else entries.push({ label: t("新建标签组…"), run: create });
    if (tabs.some((t) => ids.includes(t.id) && t.group_id))
      entries.push({
        label: t("移出标签组"),
        run: () => {
          run({
            op: "arrange_tabs",
            tabs: ids,
            group: null,
            rail: blocks.flatMap((b) => [
              ...(b.group ? [b.id] : []),
              ...b.tabs.map((t) => t.id),
            ]),
          });
          setSelection([]);
        },
      });
    if (current)
      entries.push({
        label: t("编辑标签组…"),
        run: () => open(origin, point, current.id),
      });
    entries.push({ label: t("管理标签组"), run: () => open(origin, point) });
    return entries;
  }
  function context(e: React.MouseEvent<HTMLElement>) {
    if (
      e.defaultPrevented ||
      (e.target as Element).closest("[data-tab],[data-group]")
    )
      return;
    const el = e.target as HTMLElement;
    if (
      el.closest("button") &&
      !el.closest(".catalog-tab,[data-manage-groups]")
    )
      return;
    e.preventDefault();
    const origin = e.currentTarget;
    ui.setMenu({
      origin,
      x: e.clientX,
      y: e.clientY,
      actions: actions(origin, e),
    });
  }
  function render(
    entry: (tab: any, color?: string) => React.ReactNode,
    grab: Grab,
  ) {
    return blocks.flatMap((block) => {
      const { group: g, tabs: members } = block;
      if (!g) return [entry(members[0])];
      const title = g.title || t("未命名组");
      const current = g.collapsed && members.some((t) => t.id === active);
      const hint =
        title +
        " · " +
        (members.length === 1
          ? t("1 个标签")
          : t("{n} 个标签", { n: members.length })) +
        "\n" +
        t("单击折叠或展开，右键编辑，拖动排序");
      return [
        <button
          key={g.id}
          type="button"
          className={(drop ? "group-pill" : "rs-group-pill") + " atlas-group"}
          data-group={g.id}
          data-group-color={g.color}
          data-current={!!current}
          data-drop-group={hovering === g.id || undefined}
          title={hint}
          aria-label={title}
          aria-expanded={!g.collapsed}
          onDragOver={drop ? (e) => drop(e, g.id) : undefined}
          onDrop={drop ? (e) => drop(e, g.id) : undefined}
          onPointerDown={(e) => grab(e, g.id, title + " · " + members.length)}
          onContextMenu={(e) => {
            e.preventDefault();
            open(e.currentTarget, e, g.id);
          }}
          onKeyDown={(e) => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              e.preventDefault();
              open(e.currentTarget, undefined, g.id);
            }
          }}
          onClick={() => run({ op: "group_collapse", group: g.id })}
        >
          <span className="group-chip" data-empty={!g.title || undefined}>
            {g.title && <span>{g.title}</span>}
            {!!g.collapsed && <small>{members.length}</small>}
          </span>
        </button>,
        ...(g.collapsed ? [] : members.map((tab) => entry(tab, g.color))),
      ];
    });
  }
  const manager = (
    <button
      type="button"
      data-manage-groups
      className={drop ? "desk-icon" : "rs-icon"}
      title={t("管理标签组")}
      aria-label={t("管理标签组")}
      aria-haspopup="dialog"
      aria-expanded={!!anchor && !anchor.group}
      onClick={(e) =>
        anchor?.button === e.currentTarget
          ? setAnchor(null)
          : open(e.currentTarget, e.detail ? e : undefined)
      }
    >
      <MoreHorizontal size={15} />
    </button>
  );
  const popup = anchor && (
    <ReadingGroups
      key={anchor.group || "manager"}
      anchor={anchor}
      groups={groups}
      tabs={nameOf ? tabs.map((tab) => ({ ...tab, title: nameOf(tab.path) })) : tabs}
      close={() => setAnchor(null)}
      submit={(p) => {
        if (p.op !== "group_tab") return submit(p);
        const command = arrangeStrip(blocks, [p.tab], p.group);
        return command ? submit(command) : Promise.resolve({});
      }}
      act={act}
    />
  );
  return {
    open: !!anchor,
    stripRef,
    actions,
    context,
    select,
    chosen,
    selectedIds: moving,
    render,
    reorder,
    moveGroup,
    manager,
    popup,
  };
}
