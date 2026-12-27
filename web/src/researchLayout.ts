import {
  parentSplit,
  replaceSplit,
  restoreSplits,
  type SplitTree,
  type Axis,
} from "./paneSplits";
import { leafOrder, withoutPane, type DockPlan } from "./tabDock";
import { colors } from "./tabStrip";
import type { Row } from "./shared";
import { remap, type FileResult } from "./researchExplorerPaths";

export const folderPrefix = ":catalog/";
export const paperPrefix = ":paper/";
export type EditorTab = {
  id: string;
  path: string;
  group_id?: string;
  // Keep an established pairing even if the user later ungroups the tabs.
  texPeer?: string;
};
export type EditorGroup = {
  id: string;
  title: string;
  color: string;
  tex?: { source: string; title: string };
  collapsed?: boolean;
  closed?: boolean;
  saved?: EditorTab[];
  view?: {
    panes: EditorPane[];
    active: number;
    splitTree?: SplitTree;
    remaining: string;
  };
};
type EditorPane = { id: string; tab: string; history?: string[] };
export type Layout = {
  tabs: EditorTab[];
  groups: EditorGroup[];
  rail?: string[];
  panes: EditorPane[];
  splitTree?: SplitTree;
  active: number;
  sidebar: boolean;
  sidebarWidth?: number;
  papersOpen: boolean;
  panel: boolean;
  panelTab: string;
  job: string;
};
const firstPane = { id: "0", tab: "" };
const initial: Layout = {
  tabs: [],
  groups: [],
  panes: [firstPane],
  active: 0,
  sidebar: true,
  papersOpen: true,
  panel: false,
  panelTab: "terminal",
  job: "",
};
const uid = () => crypto.randomUUID();
export function readLayout(
  key: string,
  legacy?: string,
  storage = localStorage,
  extraPrefix?: string,
): Layout {
  const validPath = (p: unknown): p is string =>
    typeof p === "string" &&
    !!p &&
    (!p.startsWith(":") ||
      p.startsWith(paperPrefix) ||
      p.startsWith(folderPrefix) ||
      (!!extraPrefix && p.startsWith(extraPrefix) && p.length > extraPrefix.length));
  try {
    const saved = JSON.parse(
      storage.getItem(key) || (legacy && storage.getItem(legacy)) || "null",
    );
    if (!Array.isArray(saved?.tabs) || !Array.isArray(saved.panes))
      return initial;
    const groups: EditorGroup[] = (
      Array.isArray(saved.groups) ? saved.groups : []
    )
      .filter((g) => typeof g?.id === "string" && typeof g.title === "string")
      .map((g) => ({
        ...g,
        saved:
          g.closed && Array.isArray(g.saved)
            ? g.saved.filter(
                (t) => typeof t?.id === "string" && validPath(t.path),
              )
            : undefined,
        color: colors.includes(g.color) ? g.color : colors[0],
      }));
    const tabs: EditorTab[] = [];
    const byPath = new Map<string, EditorTab>();
    const bySavedId = new Map<string, EditorTab>();
    for (const item of saved.tabs) {
      const path = typeof item === "string" ? item : item?.path;
      if (!validPath(path)) continue;
      const savedId = typeof item?.id === "string" ? item.id : "";
      const group = groups.find((g) => !g.closed && g.id === item?.group_id);
      let tab = byPath.get(path);
      if (!tab) {
        tab = {
          id: savedId && !bySavedId.has(savedId) ? savedId : uid(),
          path,
          texPeer: validPath(item?.texPeer) ? item.texPeer : undefined,
        };
        tabs.push(tab);
        byPath.set(path, tab);
      }
      if (!tab.group_id && group) tab.group_id = group.id;
      if (savedId && !bySavedId.has(savedId)) bySavedId.set(savedId, tab);
    }
    const panes: EditorPane[] = [];
    let active = 0;
    saved.panes.forEach((entry, index) => {
      const oldPath = typeof entry === "string";
      const tab = oldPath ? byPath.get(entry) : bySavedId.get(entry?.tab);
      if (!tab && entry?.tab !== "" && entry !== "") return;
      const history = new Set<string>();
      if (Array.isArray(entry?.history))
        for (const prev of entry.history) {
          const previous = bySavedId.get(prev);
          if (previous && previous !== tab) history.add(previous.id);
        }
      if (index === saved.active) active = panes.length;
      const id = oldPath ? String(index) : entry.id;
      panes.push({
        id:
          typeof id === "string" && !panes.some((p) => p.id === id)
            ? id
            : uid(),
        tab: tab?.id || "",
        history: [...history],
      });
    });
    return {
      ...initial,
      sidebar: saved.sidebar !== false,
      panel: !!saved.panel,
      sidebarWidth: Number.isFinite(saved.sidebarWidth)
        ? saved.sidebarWidth
        : undefined,
      panelTab: saved.panelTab || (saved.panel ? "run" : "terminal"),
      job: saved.job || "",
      papersOpen: saved.papersOpen !== false,
      tabs,
      groups,
      rail: Array.isArray(saved.rail)
        ? saved.rail.filter((id) => typeof id === "string")
        : [],
      active,
      splitTree: restoreSplits(
        saved.splitTree,
        panes.map((pane) => pane.id),
      ),
      panes: panes.length
        ? panes
        : [{ ...firstPane, tab: tabs.at(-1)?.id || "" }],
    };
  } catch {
    return initial;
  }
}

export function selectTab(layout: Layout, id: string): Layout {
  const tab = layout.tabs.find((t) => t.id === id);
  if (!tab) return layout;
  return {
    ...layout,
    panes: layout.panes.map((pane, i) => {
      if (i !== layout.active || pane.tab === id) return pane;
      const history = (pane.history || []).filter(
        (prev) => prev !== id && prev !== pane.tab,
      );
      if (pane.tab) history.unshift(pane.tab);
      return { ...pane, tab: id, history };
    }),
    groups: layout.groups.map((g) =>
      g.id === tab.group_id && g.collapsed ? { ...g, collapsed: false } : g,
    ),
  };
}

// Explorer navigation should not replace another pane if the file is already
// visible. Explicit tab switches and "Open to the side" still target a pane.
export function focusOrOpenFile(layout: Layout, path: string): Layout {
  const tab = layout.tabs.find((t) => t.path === path);
  if (!tab) return openFile(layout, path);
  const pane =
    layout.panes[layout.active]?.tab === tab.id
      ? layout.active
      : layout.panes.findIndex((p) => p.tab === tab.id);
  return selectTab(pane < 0 ? layout : { ...layout, active: pane }, tab.id);
}

export function openFile(
  layout: Layout,
  path: string,
  side: boolean | Axis = false,
  before = false,
): Layout {
  const existing = layout.tabs.find((t) => t.path === path);
  const tab = existing || { id: uid(), path };
  let next = existing ? layout : { ...layout, tabs: [...layout.tabs, tab] };
  if (side && layout.panes[layout.active].tab) {
    const origin = layout.panes[layout.active].id;
    const active = layout.active + (before ? 0 : 1);
    const panes = [...layout.panes];
    const id = uid();
    panes.splice(active, 0, { id, tab: "" });
    let splitTree = layout.splitTree;
    if (splitTree) {
      const axis =
        side === true ? parentSplit(splitTree, origin)?.axis || "x" : side;
      splitTree = replaceSplit(splitTree, origin, {
        axis,
        ratio: 0.5,
        first: before ? id : origin,
        second: before ? origin : id,
      });
    }
    next = { ...next, active, panes, splitTree };
  }
  return selectTab(next, tab.id);
}

export function dockTab(layout: Layout, tab: string, plan: DockPlan): Layout {
  if (!layout.tabs.some((entry) => entry.id === tab)) return layout;
  const views = new Map(layout.panes.map((pane) => [pane.id, pane]));
  if (plan.action === "split") views.set(plan.active, { id: plan.active, tab });
  const ids = leafOrder(plan.tree);
  if (ids.length !== views.size || ids.some((id) => !views.has(id)))
    return layout;
  const next = {
    ...layout,
    active: ids.indexOf(plan.active),
    panes: ids.map((id) => views.get(id)!),
    splitTree: plan.action === "focus" ? layout.splitTree : plan.tree,
  };
  return selectTab(next, tab);
}

export function closePane(layout: Layout, id: string): Layout {
  const slot = layout.panes.findIndex((p) => p.id === id);
  if (slot < 0 || layout.panes.length === 1) return layout;
  const panes = layout.panes.filter((_, i) => i !== slot);
  let active = layout.active - Number(slot < layout.active);
  let splitTree = layout.splitTree;
  const parent = splitTree && parentSplit(splitTree, id);
  if (parent) {
    const rest = withoutPane(splitTree, id);
    splitTree = typeof rest === "string" ? undefined : rest;
  }
  if (layout.active === slot) {
    // If the left/top pane went away, its sibling moved into the same slot.
    active = parent?.first === id ? slot : Math.max(0, slot - 1);
  }
  return { ...layout, panes, active, splitTree };
}

// A user-created empty group is a drop target. A generated one can go away
// with its last tab. Closing a whole group explicitly still saves its tabs.
function pruneTexGroups(layout: Layout): Layout {
  const groups = layout.groups.filter(
    (g) => !g.tex || g.closed || layout.tabs.some((t) => t.group_id === g.id),
  );
  return groups.length === layout.groups.length
    ? layout
    : { ...layout, groups };
}

export function closeTab(layout: Layout, id: string): Layout {
  const index = layout.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return layout;
  const tabs = layout.tabs.filter((tab) => tab.id !== id);
  const fallback = tabs[Math.max(0, index - 1)]?.id || "";
  const panes = layout.panes.map((pane) => {
    const history = (pane.history || []).filter((prev) => prev !== id);
    if (pane.tab !== id)
      return history.length === (pane.history?.length || 0)
        ? pane
        : { ...pane, history };
    return { ...pane, tab: history.shift() || fallback, history };
  });
  let next = pruneTexGroups({ ...layout, tabs, panes });
  const closing = layout.tabs[index];
  if (closing.texPeer) {
    // Closing a split output should not replace it with a second editor
    // showing the very same source file.
    for (const pane of layout.panes) {
      if (pane.tab !== id) continue;
      const replacement = panes.find((p) => p.id === pane.id)?.tab;
      if (next.panes.some((p) => p.id !== pane.id && p.tab === replacement))
        next = closePane(next, pane.id);
    }
    const group = next.groups.find((g) => g.id === closing.group_id);
    const remaining = next.tabs.filter((t) => t.group_id === group?.id);
    if (
      group?.tex &&
      !group.closed &&
      group.title === group.tex.title &&
      remaining.length === 1 &&
      remaining[0].path === closing.texPeer
    ) {
      next = {
        ...next,
        groups: next.groups.filter((g) => g !== group),
        tabs: next.tabs.map((t) =>
          t === remaining[0]
            ? { ...t, group_id: undefined, texPeer: undefined }
            : t,
        ),
      };
    }
  }
  return layout.panes[layout.active].tab === id
    ? selectTab(next, next.panes[next.active].tab)
    : next;
}

function mapTab(tab: EditorTab, map: (path: string) => string | null) {
  const path = map(tab.path);
  if (!path) return null;
  const texPeer = tab.texPeer ? (map(tab.texPeer) ?? undefined) : undefined;
  return path === tab.path && texPeer === tab.texPeer
    ? tab
    : { ...tab, path, texPeer };
}

export function remapFiles(layout: Layout, result: FileResult): Layout {
  let next = layout;
  for (const tab of layout.tabs)
    if (remap(tab.path, result) === null) next = closeTab(next, tab.id);
  const move = (path: string) => remap(path, result);
  const { groups } = mapSavedTabs(next, move);
  return {
    ...next,
    tabs: next.tabs.map((t) => mapTab(t, move)!),
    groups: groups.map((g) => {
      if (!g.tex) return g;
      const source = move(g.tex.source);
      if (!source || source === g.tex.source) return g;
      const title = source.split("/").pop()!;
      return {
        ...g,
        tex: { source, title },
        title: g.title === g.tex.title ? title : g.title,
      };
    }),
  };
}

export function mapSavedTabs(
  layout: Layout,
  map: (path: string) => string | null,
): Layout {
  if (!layout.groups.some((g) => g.closed)) return layout;
  const groups = layout.groups.map((g) =>
    g.closed
      ? {
          ...g,
          saved: (g.saved || []).flatMap((t) => mapTab(t, map) ?? []),
        }
      : g,
  );
  return { ...layout, groups };
}

function arrangement(layout: Layout) {
  return JSON.stringify([
    layout.panes.map((p) => [p.id, p.tab]),
    layout.splitTree,
  ]);
}

function closeGroup(layout: Layout, group: EditorGroup): Layout {
  const saved = layout.tabs.filter((t) => t.group_id === group.id);
  const closing = new Set(saved.map((t) => t.id));
  // Remove only affected panes. Closing a two-pane group must not produce two
  // copies of the same fallback document or disturb a surviving split.
  let next = layout;
  for (const pane of layout.panes)
    if (closing.has(pane.tab)) next = closePane(next, pane.id);
  for (const tab of saved) next = closeTab(next, tab.id);
  const view =
    layout.panes.length > 1 && layout.panes.some((p) => closing.has(p.tab))
      ? {
          panes: layout.panes,
          active: layout.active,
          splitTree: layout.splitTree,
          remaining: arrangement(next),
        }
      : undefined;
  return {
    ...next,
    groups: layout.groups.map((g) =>
      g.id === group.id ? { ...g, closed: true, saved, view } : g,
    ),
  };
}

function openGroup(layout: Layout, group: EditorGroup): Layout {
  const tabs = [...layout.tabs];
  let first = "";
  for (const saved of group.saved || []) {
    const index = tabs.findIndex((t) => t.path === saved.path);
    if (index < 0) {
      tabs.push(saved);
      first ||= saved.id;
    } else if (!tabs[index].group_id) {
      tabs[index] = { ...tabs[index], group_id: group.id };
      first ||= tabs[index].id;
    }
  }
  const groups = layout.groups.map((g) =>
    g === group
      ? {
          ...g,
          collapsed: false,
          closed: false,
          saved: undefined,
          view: undefined,
        }
      : g,
  );
  const next = { ...layout, tabs, groups };
  // Restore a split only if the user has not repurposed any surviving pane.
  const view = group.view;
  const ids = new Set(tabs.map((t) => t.id));
  if (
    first &&
    view?.remaining === arrangement(layout) &&
    Array.isArray(view.panes) &&
    view.panes[view.active] &&
    view.panes.every((p) => ids.has(p?.tab))
  ) {
    const panes = view.panes.map((p) => ({
      ...p,
      history: (p.history || []).filter((id) => ids.has(id)),
    }));
    const splitTree = restoreSplits(
      view.splitTree,
      panes.map((p) => p.id),
    );
    return { ...next, panes, active: view.active, splitTree };
  }
  return first ? selectTab(next, first) : next;
}

// Both the file workspaces and the reader consume the same tab-strip commands.
// Closing a group stores only tab identities, never document contents.
export function editGroups(layout: Layout, p: Row): Layout {
  const { tabs, groups } = layout;
  if (p.op === "focus") return selectTab(layout, p.tab);
  if (p.op === "new_group") {
    const group = { id: p.id, title: p.title, color: p.color };
    const ids = new Set(p.tabs);
    return pruneTexGroups({
      ...layout,
      groups: [...groups, group],
      tabs: tabs.map((t) => (ids.has(t.id) ? { ...t, group_id: group.id } : t)),
    });
  }
  const group = groups.find((g) => g.id === p.group);
  if (p.op === "arrange_tabs") {
    if (p.group && (!group || group.closed)) return layout;
    const rail: string[] = p.rail;
    const rank = new Map(rail.map((id, i) => [id, i]));
    const ids = new Set(p.tabs);
    const next = tabs.map((t) =>
      ids.has(t.id) ? { ...t, group_id: p.group || undefined } : t,
    );
    next.sort(
      (a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity),
    );
    return pruneTexGroups({ ...layout, rail, tabs: next });
  }
  if (!group) return layout;
  switch (p.op) {
    case "group_close":
      return group.closed ? layout : closeGroup(layout, group);
    case "group_restore":
      return group.closed ? openGroup(layout, group) : layout;
    case "group_forget":
    case "group_delete": {
      const next =
        p.op === "group_forget" && !group.closed
          ? closeGroup(layout, group)
          : layout;
      return {
        ...next,
        groups: next.groups.filter((g) => g.id !== group.id),
        tabs: next.tabs.map((t) =>
          t.group_id === group.id ? { ...t, group_id: undefined } : t,
        ),
      };
    }
    case "group_edit":
    case "group_collapse":
      return {
        ...layout,
        groups: groups.map((g) =>
          g === group
            ? {
                ...g,
                title: p.title ?? g.title,
                color: p.color ?? g.color,
                collapsed:
                  p.op === "group_collapse" ? !g.collapsed : g.collapsed,
              }
            : g,
        ),
      };
    default:
      return layout;
  }
}
