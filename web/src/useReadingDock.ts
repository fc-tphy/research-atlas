import { useEffect, useMemo, useState } from "react";
import { captureSplits, replaceSplit, restoreSplits, type SplitTree, type Axis } from "./paneSplits";
import { leafOrder, withoutPane } from "./tabDock";
import { useTabDrag, workspaceSelector } from "./useTabDrag";
import { stored, remember } from "./workspaceUI";
import { t } from "./locale";
import type { Row } from "./shared";

// The reader service owns pane IDs and reading positions. Only the spatial
// arrangement and divider ratios are local, just like the reader's widths.
function reconcile(
  tree: SplitTree | undefined,
  ids: string[],
): SplitTree | undefined {
  if (!tree || ids.length < 2) return;
  const old = leafOrder(tree);
  if (!old.some((id) => ids.includes(id))) return;
  for (const id of old) if (!ids.includes(id)) tree = withoutPane(tree, id);
  for (const id of ids) {
    if (old.includes(id)) continue;
    const last = leafOrder(tree).at(-1);
    tree = replaceSplit(tree, last, {
      axis: "x",
      ratio: 0.5,
      first: last,
      second: id,
    });
  }
  return tree;
}

export function useReadingDock(
  storage: string,
  tabs: Row[],
  layout: Row,
  dragging: (id: string) => void,
  submit: (input: Row) => Promise<Row>,
  act: (run: () => Promise<unknown>) => void,
  strip: Pick<Parameters<typeof useTabDrag>[0], "reorder" | "moveGroup" | "stripRef">,
  position: (id: string, pane: string) => Row,
) {
  const key = storage + ":reader-splits";
  const ids: string[] = layout.panes || [];
  const [saved, setSaved] = useState<SplitTree | undefined>(() => {
    const record = stored<Row>(key, {});
    return Array.isArray(record.ids)
      ? restoreSplits(record.tree, record.ids)
      : undefined;
  });
  const tree = useMemo(() => reconcile(saved, ids), [saved, layout.panes]);
  useEffect(() => {
    if (!layout.panes) return;
    if (tree !== saved) setSaved(tree);
    remember(key, tree ? { ids: leafOrder(tree), tree } : null);
  }, [tree, saved, !!layout.panes, key]);

  const ordered = tree ? leafOrder(tree) : ids;
  const grab = useTabDrag({
    stripRef: strip.stripRef,
    tabs,
    tree,
    active: layout.activePane,
    panes: ordered.map((id) => ({ id, tab: layout[id] })),
    dragging,
    reorder: strip.reorder,
    moveGroup: strip.moveGroup,
    dock: (tab, plan) =>
      act(async () => {
        if (plan.action === "focus")
          return submit({ op: "focus", tab, pane: plan.active });
        if (plan.action === "split") {
          const from = ids.find((id) => layout[id] === tab);
          const state = await submit({
            op: "split",
            tab,
            position: from ? position(tab, from) : undefined,
          });
          setSaved(
            replaceSplit(plan.tree, plan.active, state.layout.activePane),
          );
        } else {
          await submit({ op: "activate_pane", pane: plan.active });
          setSaved(plan.tree);
        }
      }),
  });
  function groupLayout(command: Row, next: Row) {
    if (!command.group) return;
    const groupKey = key + ":" + command.group;
    if (
      command.op === "group_close" &&
      tree &&
      ids.length !== next.panes.length
    ) {
      remember(groupKey, { tree, ids: ordered });
    } else if (
      ["group_restore", "group_delete", "group_forget"].includes(command.op)
    ) {
      const record = stored<Row>(groupKey, null);
      if (!record) return;
      remember(groupKey, null);
      if (
        command.op === "group_restore" &&
        Array.isArray(record.ids) &&
        record.ids.length === next.panes.length &&
        record.ids.every((id) => next.panes.includes(id))
      ) {
        setSaved(restoreSplits(record.tree, record.ids));
      }
    }
  }
  return {
    grab,
    splitAt(origin: HTMLElement, tab: string, axis: Axis, before: boolean) {
      const pane = layout.activePane;
      const root = origin.closest<HTMLElement>(workspaceSelector);
      if (!ids.includes(pane) || !root) return;
      const base = tree ?? captureSplits(root, ids);
      const from = layout[pane] === tab ? pane : ids.find(id => layout[id] === tab);
      act(async () => {
        const state = await submit({op:"split",tab,position:from ? position(tab,from) : undefined});
        const added = state.layout.activePane;
        if (added && !ids.includes(added)) setSaved(replaceSplit(base,pane,{
          axis,ratio:0.5,first:before ? added : pane,second:before ? pane : added,
        }));
      });
    },
    groupLayout,
    ordered,
    custom: tree
      ? {
          tree,
          active: layout.activePane,
          commit: setSaved,
          labels: { x: t("调整并排窗口宽度"), y: t("调整上下窗口高度") },
        }
      : undefined,
  };
}
