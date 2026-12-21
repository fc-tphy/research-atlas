import React, { useState } from "react";
import {
  ArrowDownFromLine,
  ArrowRightFromLine,
  Columns2,
  Rows2,
  Square,
} from "lucide-react";
import { Nearby, atButton } from "./Nearby";
import {
  captureSplits,
  parentSplit,
  replaceSplit,
  type Axis,
  type SplitTree,
} from "./paneSplits";
import { openFile, type Layout } from "./researchLayout";
import { panePath } from "./writingLayout";
import { tr } from "./writingUtils";

export function useWritingPaneMenu(
  root: React.RefObject<HTMLElement>,
  layout: Layout,
  update: React.Dispatch<React.SetStateAction<Layout>>,
) {
  const [menu, setMenu] = useState<{
    anchor: ReturnType<typeof atButton>;
    origin: string;
    tree: SplitTree;
  } | null>(null);
  const label = tr("Arrange active pane", "当前窗格布局");
  function show(anchor: ReturnType<typeof atButton>, origin: string) {
    const tree =
      layout.splitTree ||
      captureSplits(
        root.current,
        layout.panes.map((p) => p.id),
      );
    setMenu({ anchor, tree, origin });
  }
  function context(e: React.MouseEvent) {
    if (e.defaultPrevented) return;
    const el = e.target as HTMLElement;
    const bar = el.closest<HTMLElement>(
      ".wa-edit-tools, .wa-pdf-tools, .wa-linked-reader > header, .pc-table > header",
    );
    const id = bar?.closest<HTMLElement>(".rs-pane")?.dataset.pane;
    if (!id || el.closest("button, a, input, select, [role=separator]")) return;
    e.preventDefault();
    update((old) => ({
      ...old,
      active: old.panes.findIndex((p) => p.id === id),
    }));
    show(atButton(bar, e), id);
  }
  const control = (
    <button
      type="button"
      className="rs-icon"
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={!!menu}
      disabled={!panePath(layout)}
      onClick={(e) =>
        menu
          ? setMenu(null)
          : show(atButton(e.currentTarget), layout.panes[layout.active].id)
      }
    >
      <Columns2 size={15} />
    </button>
  );
  function popup(nameOf: (path: string) => string) {
    if (!menu) return null;
    const { tree, origin, anchor } = menu;
    const active = layout.panes.findIndex((p) => p.id === origin);
    if (active < 0) return null;
    const pane = layout.panes[active];
    const path = panePath(layout, pane);
    const parent = parentSplit(tree, origin);
    const finish = (next: Layout) => {
      setMenu(null);
      update(next);
    };
    const split = (axis: Axis) =>
      finish(openFile({ ...layout, active, splitTree: tree }, path, axis));
    const rotate = () => {
      const splitTree = replaceSplit(tree, parent, {
        ...parent,
        axis: parent.axis === "x" ? "y" : "x",
      });
      finish({ ...layout, active, splitTree });
    };
    return (
      <Nearby
        menu
        anchor={anchor}
        label={label}
        close={() => setMenu(null)}
        className="wa-split-options wa-pane-options"
      >
        <small className="wa-ell" title={nameOf(path)}>
          {nameOf(path)}
        </small>
        <button role="menuitem" onClick={() => split("x")}>
          <ArrowRightFromLine />
          {tr("Split right", "向右拆分")}
        </button>
        <button role="menuitem" onClick={() => split("y")}>
          <ArrowDownFromLine />
          {tr("Split down", "向下拆分")}
        </button>
        {parent && (
          <>
            <hr />
            <button role="menuitem" onClick={rotate}>
              {parent.axis === "x" ? (
                <>
                  <Rows2 />
                  {tr("Stack these panes", "改为上下排列")}
                </>
              ) : (
                <>
                  <Columns2 />
                  {tr("Place side by side", "改为左右并排")}
                </>
              )}
            </button>
            <button
              role="menuitem"
              onClick={() =>
                finish({
                  ...layout,
                  active: 0,
                  panes: [pane],
                  splitTree: undefined,
                })
              }
            >
              <Square />
              {tr("Keep only this pane", "仅保留此窗格")}
            </button>
          </>
        )}
      </Nearby>
    );
  }
  return { control, popup, context };
}
