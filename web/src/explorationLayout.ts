import {
  closePane, focusOrOpenFile, openFile, paperPrefix, selectTab, type Layout,
} from "./researchLayout";
import { parentSplit, replaceSplit } from "./paneSplits";
import type { Row } from "./shared";

// A reading pair names two ordinary panes, never a second copy of the editor.
// Both identities must still be on screen before the reader can be reused.
type Pair = { editor: string; note: string; reader: string; source: string };
type Visit = { id: string; focus?: Row };
type Trail = { entries: Visit[]; at: number };
export type ReadingLayout = Layout & {
  pairs?: Pair[];
  destination?: { slot: string; path: string; focus: Row };
  trails?: Record<string, Trail>;
};

export function panePath(l: Layout, id: string) {
  const tab = l.panes.find(p => p.id === id)?.tab;
  return l.tabs.find(t => t.id === tab)?.path;
}
export function livePairs(l: ReadingLayout): Pair[] {
  if (!Array.isArray(l.pairs)) return [];
  return l.pairs.filter(p => p && p.reader !== p.editor &&
    panePath(l, p.editor) === p.note && panePath(l, p.reader) === paperPrefix + p.source);
}

function bind(l: ReadingLayout, pair: Pair): ReadingLayout {
  return { ...l, pairs: [pair, ...livePairs(l).filter(p => p.reader !== pair.reader)] };
}

function visit(l: ReadingLayout, focus?: Row): ReadingLayout {
  const slot = l.panes[l.active].id;
  // A repeated click on the same location must still produce a new jump.
  return { ...l, destination: focus ? { slot, path: panePath(l, slot)!, focus: { ...focus } } : undefined };
}

export function openItemTab(l: ReadingLayout, path: string, side: boolean, focus?: Row) {
  const next = side ? openFile(l, path, true) : focusOrOpenFile(l, path);
  return visit(next, focus);
}

function beside(l: ReadingLayout, path: string, before: boolean, stacked: boolean) {
  const axis = stacked ? "y" : "x";
  const next = openFile(l, path, axis, before);
  if (next.panes.length === 2 && !next.splitTree)
    next.splitTree = { first: next.panes[0].id, second: next.panes[1].id, axis, ratio: 0.5 };
  return next;
}

export function showOriginal(
  l: ReadingLayout, editor: string, note: string, target: Visit,
  sources: string[], stacked: boolean, historyIndex?: number,
): ReadingLayout {
  const origin = l.panes.findIndex(p => p.id === editor);
  if (origin < 0 || panePath(l, editor) !== note) return l;
  const path = paperPrefix + target.id;
  const pairs = livePairs(l);
  const last = pairs.find(p => p.editor === editor);
  const visible = pairs.find(p => p.editor === editor && p.source === target.id)?.reader ||
    l.panes.find(p => panePath(l, p.id) === path)?.id;
  const related = l.panes.filter(p => sources.some(s => paperPrefix + s === panePath(l, p.id))
    && !pairs.some(pair => pair.reader === p.id));
  const reader = visible || last?.reader || (related.length === 1 && related[0].id);
  const next = reader
    ? openFile({ ...l, active: l.panes.findIndex(p => p.id === reader) }, path)
    : beside({ ...l, active: origin }, path, true, stacked);
  const pair = { editor, note, source: target.id, reader: next.panes[next.active].id };
  const trail = l.trails?.[note];
  let entries = trail?.entries || [];
  let at = historyIndex ?? trail?.at ?? -1;
  if (historyIndex == null && (at < 0 || JSON.stringify(entries[at]) !== JSON.stringify(target))) {
    entries = [...entries.slice(0, at + 1), target].slice(-100);
    at = entries.length - 1;
  }
  return {
    ...bind(visit(next, target.focus), pair),
    active: next.panes.findIndex(p => p.id === editor),
    trails: { ...l.trails, [note]: { entries, at } },
  };
}

export function showNote(l: ReadingLayout, reader: string, source: string, note: string,
  stacked: boolean, focus?: Row): ReadingLayout {
  const origin = l.panes.findIndex(p => p.id === reader);
  if (origin < 0 || panePath(l, reader) !== paperPrefix + source) return l;
  const visible = l.panes.find(p => panePath(l, p.id) === note);
  const next = visible ? focusOrOpenFile(l, note) : beside({ ...l, active: origin }, note, false, stacked);
  return bind(visit(next, focus), { reader, source, note, editor: next.panes[next.active].id });
}

export function turnPair(l: ReadingLayout, editor: string, reader: string) {
  const tree = l.splitTree;
  const parent = tree && parentSplit(tree, editor);
  if (!parent || (parent.first !== reader && parent.second !== reader)) return l;
  const split = { ...parent, axis: parent.axis === "x" ? "y" as const : "x" as const };
  return { ...l, splitTree: parent === tree ? split : replaceSplit(tree, parent, split) };
}

// Choosing a source tab from the associated note changes the reader only.
export function chooseReadingTab(l: ReadingLayout, id: string): ReadingLayout {
  const tab = l.tabs.find(t => t.id === id);
  const current = l.panes[l.active].id;
  const pair = livePairs(l).find(p => p.editor === current || p.reader === current);
  if (!tab || !pair) return selectTab(l, id);
  const visible = l.panes.findIndex(p => p.tab === id);
  if (visible >= 0) return selectTab({ ...l, active: visible }, id);
  if (!tab.path.startsWith(paperPrefix)) return selectTab(l, id);
  const active = l.panes.findIndex(p => p.id === pair.reader);
  return bind(selectTab({ ...l, active }, id), { ...pair, source: tab.path.slice(paperPrefix.length) });
}

export function reconcileReading(old: ReadingLayout, next: ReadingLayout): ReadingLayout {
  if (old === next) return old;
  if (next.tabs.length < old.tabs.length) {
    for (const p of old.panes) {
      if (next.tabs.some(t => t.id === p.tab)) continue;
      const replacement = next.panes.find(n => n.id === p.id);
      if (replacement && next.panes.some(n => n.id !== p.id && n.tab === replacement.tab))
        next = closePane(next, p.id);
    }
    // If closing B restored A in the reader's own history, keep the note
    // bound to that reader. Never adopt an unrelated fallback tab.
    for (const pair of livePairs(old)) {
      const previous = old.panes.find(p => p.id === pair.reader);
      const restored = next.panes.find(p => p.id === pair.reader);
      if (!restored || !previous?.history?.includes(restored.tab) ||
          next.tabs.some(t => t.id === previous.tab) || panePath(next, pair.editor) !== pair.note) continue;
      const path = panePath(next, pair.reader);
      if (!path?.startsWith(paperPrefix)) continue;
      const source = path.slice(paperPrefix.length);
      next = bind(next, { ...pair, source });
      const trail = next.trails?.[pair.note];
      const at = trail?.entries.map(entry => entry.id).lastIndexOf(source);
      if (trail && at >= 0) next = { ...next, trails: { ...next.trails, [pair.note]: { ...trail, at } } };
    }
    if (next.trails) next = { ...next, trails: Object.fromEntries(Object.entries(next.trails)
      .filter(([id]) => next.tabs.some(t => t.path === id))) };
  }
  const jump = next.destination;
  if (jump && panePath(next, jump.slot) !== jump.path) next = { ...next, destination: undefined };
  if (next.pairs?.length) next = { ...next, pairs: livePairs(next) };
  return next;
}
