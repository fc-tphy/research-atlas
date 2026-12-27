import { canStartDrag } from "./primaryDrag";
import React, { Fragment, useLayoutEffect, useRef, useState } from "react";
import {
  dividerSize,
  paneMinimum,
  panePreferred,
  splitGeometry,
  visibleOffset,
  replaceSplit,
  type SplitTree,
} from "./paneSplits";
import { t } from "./locale";
import "./resizable-panes.css";

type Track = { id: string; content: React.ReactNode; weight?: number };
type Weights = Record<string, number>;
type Props = {
  tracks: Track[];
  className: string;
  storageKey: string;
  label: string;
  verticalStack?: boolean;
  wrap?: boolean;
  minSize?: number;
  collapseLast?: boolean;
  custom?: {
    tree: SplitTree;
    active: string;
    commit: (tree: SplitTree) => void;
    labels: { x: string; y: string };
  };
};
function savedWeights(key: string): Weights {
  try {
    const data = JSON.parse(localStorage.getItem(key) || "{}");
    return Object.fromEntries(
      Object.entries(data).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1]) &&
          entry[1] > 0,
      ),
    );
  } catch {
    return {};
  }
}

export function ResizablePanes({
  tracks,
  className,
  storageKey,
  label,
  verticalStack,
  wrap = true,
  minSize,
  collapseLast,
  custom,
}: Props) {
  const [weights, setWeights] = useState(() => savedWeights(storageKey));
  // Switch saved proportions without remounting editors or PDF viewers.
  const loadedKey = useRef(storageKey);
  useLayoutEffect(() => {
    if (loadedKey.current === storageKey) return;
    loadedKey.current = storageKey;
    setWeights(savedWeights(storageKey));
  }, [storageKey]);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [draft, setDraft] = useState<{ base: SplitTree; tree: SplitTree }>();
  const autoWrap = wrap && !verticalStack && !custom;
  const mixed = !!custom;
  useLayoutEffect(() => {
    if (!autoWrap && !mixed) return;
    const element = root.current;
    const measure = () => {
      setWidth(element.clientWidth);
      if (mixed) setHeight(element.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [autoWrap, mixed]);
  const known = tracks.map((t) => weights[t.id]).filter(Boolean);
  const average = known.length
    ? known.reduce((a, b) => a + b, 0) / known.length
    : 1;
  const grow = (track: Track) => weights[track.id] ?? (track.weight || average);
  const minimum = minSize ?? (verticalStack ? 48 : 140);
  const sashWidth = dividerSize;
  const fixedRow = !wrap && !verticalStack && tracks.length > 1;
  const rowMin = tracks.length * minimum + (tracks.length - 1) * sashWidth;
  const columns = !autoWrap
    ? Math.max(1, tracks.length)
    : Math.max(1, Math.floor((width + sashWidth) / (300 + sashWidth)));
  // A wrapped row has its own height. Keep that weight distinct from the
  // pane widths so a narrower window does not overwrite horizontal splits.
  const rowCount = Math.ceil(tracks.length / columns);
  const rowKey = (row: number) => "@row:" + row;
  const rowWeight = (row: number) => weights[rowKey(row)] ?? 1;
  const rowBase = paneMinimum.height;
  const rowBoundary = (i: number) => autoWrap && i > 0 && i % columns === 0;
  const rows = Array.from({ length: rowCount }, (_, i) => rowWeight(i));
  const rowTotal = rows.reduce((a, b) => a + b, 0);
  const reservedHeight = rowCount * rowBase + (rowCount - 1) * sashWidth;
  // Keep some room to drag even when the rows together require scrolling.
  const gridTemplateRows = rowCount > 1
    ? rows.map(weight =>
        `calc(${rowBase}px + max(0px, 100% - ${reservedHeight}px, ${rowCount * (Math.max(180, panePreferred.height) - rowBase)}px) * ${weight / rowTotal})`
      ).join(` ${sashWidth}px `)
    : undefined;
  // Siblings keep their keys and DOM parents when a resize moves them to a new row.
  const geometry =
    custom &&
    splitGeometry(
      draft?.base === custom.tree ? draft.tree : custom.tree,
      width,
      height,
    );
  useLayoutEffect(() => {
    const area = root.current;
    const box = geometry?.boxes.get(custom?.active);
    if (!box || !width || !height) return;
    const offset = visibleOffset(area, box);
    area.scrollLeft = offset.left;
    area.scrollTop = offset.top;
  }, [custom?.active, custom?.tree, width, height]);
  const positions: {
    pane: React.CSSProperties;
    handle?: React.CSSProperties;
  }[] = [];
  for (let start = 0; !geometry && start < tracks.length; start += columns) {
    const row = tracks.slice(start, start + columns);
    const total = row.reduce((sum, track) => sum + grow(track), 0);
    const reserved = (row.length - 1) * sashWidth + row.length * minimum;
    const rowIndex = Math.floor(start / columns);
    const gridArea = rowIndex * 2 + 1 + " / 1";
    let preceding = 0;
    row.forEach((track, col) => {
      const fraction = grow(track) / total;
      const offset = (handles: number) =>
        `calc(${preceding * 100}% + ${col * minimum + handles * sashWidth - reserved * preceding}px)`;
      positions.push({
        pane: verticalStack
          ? {
              // A folded lower section no longer contributes its share. Make the
              // upper tree fill the space even if its saved weight is below 1.
              flexGrow: tracks.length === 1 || (collapseLast && !col) ? 1 : grow(track),
              flexBasis: minSize,
            }
          : {
              gridArea,
              marginInlineStart: offset(col),
              width: `calc(${fraction * 100}% + ${minimum - reserved * fraction}px)`,
            },
        handle: verticalStack
          ? undefined
          : !col
            ? { gridArea: rowIndex * 2 + " / 1" }
            : { gridArea, marginInlineStart: offset(col - 1), width: sashWidth },
      });
      preceding += fraction;
    });
  }

  function begin(index: number) {
    if (geometry) {
      const { node, start, sum, min, max } = geometry.dividers.get(
        tracks[index + 1].id,
      );
      let tree = custom.tree;
      return {
        start,
        sum,
        place(size: number) {
          if (min >= max) return;
          const ratio = Math.max(min, Math.min(max, size)) / sum;
          tree = replaceSplit(custom.tree, node, { ...node, ratio });
          setDraft({ base: custom.tree, tree });
        },
        finish(commit: boolean) {
          setDraft(undefined);
          if (commit) custom.commit(tree);
        },
      };
    }
    const nodes = Array.from(root.current.children).filter((el) =>
      el.classList.contains("split-track"),
    ) as HTMLElement[];
    const betweenRows = rowBoundary(index + 1);
    const dimension = verticalStack || betweenRows ? "height" : "width";
    const start = nodes[index].getBoundingClientRect()[dimension];
    const sum = start + nodes[index + 1].getBoundingClientRect()[dimension];
    const min = Math.min(betweenRows ? rowBase : minimum, sum / 2);
    const initial = Object.fromEntries(tracks.map((t) => [t.id, grow(t)]));
    if (autoWrap) {
      // Preserve heights across a temporary change in the number of columns.
      for (let i = 0; i < tracks.length; i++) {
        if (i < rowCount || weights[rowKey(i)]) initial[rowKey(i)] = rowWeight(i);
      }
    }
    const row = Math.floor(index / columns);
    const a = betweenRows ? rowKey(row) : tracks[index].id;
    const b = betweenRows ? rowKey(row + 1) : tracks[index + 1].id;
    const pairWeight = initial[a] + initial[b];
    let next = initial;
    function place(size: number) {
      const first = Math.min(sum - min, Math.max(min, size));
      const base = verticalStack && minSize == null ? 0 : min;
      // With both panes at minimum size, keep their ratio for when space returns.
      if (sum <= 2 * base) return;
      const share = Math.max(
        0.0001,
        Math.min(0.9999, (first - base) / (sum - 2 * base)),
      );
      next = {
        ...initial,
        [a]: pairWeight * share,
        [b]: pairWeight * (1 - share),
      };
      setWeights(next);
    }
    return {
      start,
      sum,
      place,
      finish(commit: boolean) {
        if (!commit) {
          setWeights(initial);
          return;
        }
        try {
          localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {}
        setWeights(next);
      },
    };
  }
  function drag(
    e: React.PointerEvent<HTMLDivElement>,
    index: number,
    stacked: boolean,
  ) {
    if (!canStartDrag(e)) return;
    e.preventDefault();
    const sash = e.currentTarget,
      start = stacked ? e.clientY : e.clientX;
    const pair = begin(index);
    sash.focus({ preventScroll: true });
    if (e.nativeEvent.isTrusted) sash.setPointerCapture(e.pointerId);
    const pointerId = e.pointerId;
    const move = (event: PointerEvent) => {
      if (event.pointerId === pointerId)
        pair.place(pair.start + (stacked ? event.clientY : event.clientX) - start);
    };
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      sash.removeEventListener("pointermove", move);
      sash.removeEventListener("pointerup", finish);
      sash.removeEventListener("lostpointercapture", finish);
      if (event.type === "pointerup") move(event);
      if (sash.isConnected) pair.finish(event.type === "pointerup");
    };
    sash.addEventListener("pointermove", move);
    sash.addEventListener("pointerup", finish);
    sash.addEventListener("lostpointercapture", finish);
  }

  return (
    <div
      ref={root}
      className={className + " atlas-splits"}
      data-axis={mixed ? "mixed" : verticalStack ? "y" : "x"}
      data-multiple={tracks.length > 1}
      data-folded={collapseLast || undefined}
      style={
        {
          "--split-min": minimum + "px",
          "--split-view-width": mixed && width ? width + "px" : undefined,
          "--split-view-height": mixed && height ? height + "px" : undefined,
          gridTemplateRows,
          gridTemplateColumns:
            fixedRow && !mixed ? `minmax(${rowMin}px, 1fr)` : undefined,
        } as React.CSSProperties
      }
    >
      {tracks.map((track, i) => {
        const box = geometry?.boxes.get(track.id);
        const divider = geometry?.dividers.get(track.id);
        const betweenRows = rowBoundary(i);
        const stacked = divider ? divider.node.axis === "y" : verticalStack || betweenRows;
        const handle = geometry ? !!divider : i > 0 && !collapseLast;
        const row = Math.floor(i / columns);
        return (
          <Fragment key={track.id}>
            {handle && (
              <div
                role="separator"
                tabIndex={0}
                className="split-handle"
                style={divider ? divider.box : positions[i].handle}
                aria-label={divider ? custom.labels[divider.node.axis]
                  : betweenRows ? t("调整上下窗口高度") : label}
                aria-orientation={stacked ? "horizontal" : "vertical"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(
                  divider
                    ? (100 * divider.start) / divider.sum
                    : betweenRows
                      ? (100 * rowWeight(row - 1)) / (rowWeight(row - 1) + rowWeight(row))
                      : (100 * grow(tracks[i - 1])) / (grow(tracks[i - 1]) + grow(track)),
                )}
                onPointerDown={(e) => drag(e, i - 1, stacked)}
                onDoubleClick={() => {
                  const pair = begin(i - 1);
                  const a = betweenRows ? 1 : tracks[i - 1].weight || 1,
                    b = betweenRows ? 1 : track.weight || 1;
                  pair.place((pair.sum * a) / (a + b));
                  pair.finish(true);
                }}
                onKeyDown={(e) => {
                  const previous = stacked ? "ArrowUp" : "ArrowLeft",
                    next = stacked ? "ArrowDown" : "ArrowRight";
                  if (![previous, next, "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const pair = begin(i - 1);
                  pair.place(
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? pair.sum
                        : pair.start + (e.key === next ? 16 : -16),
                  );
                  pair.finish(true);
                }}
              />
            )}
            <div
              key="pane"
              className="split-track"
              data-track={track.id}
              data-fit-x={!!width && box?.width > width || undefined}
              data-fit-y={!!height && box?.height > height || undefined}
              style={geometry ? box : positions[i].pane}
            >
              {track.content}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
