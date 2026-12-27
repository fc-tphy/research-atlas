import {
  closePane,
  closeTab,
  mapSavedTabs,
  openFile,
  readLayout,
  type Layout,
} from "./researchLayout";
import { isTeX } from "./writingFigures";
import { pathFor } from "./writingUtils";

// File tabs use stable resource IDs, so a rename doesn't break a pane or its history.
export const preview = "compiled-pdf";
export const buildPrefix = ":build-output:";
export function readWritingLayout(key: string, storage = localStorage) {
  return readLayout(key, undefined, storage, buildPrefix);
}
export const fileTab = (path: string) =>
  !!path && !path.startsWith(":") && path !== preview;
export function panePath(layout: Layout, pane = layout.panes[layout.active]) {
  return layout.tabs.find((t) => t.id === pane.tab)?.path || "";
}
export function validFiles(layout: Layout, data: any) {
  let next = layout;
  const valid = (path: string) =>
    path === preview
      ? !!data.builds?.pdf
      : path.startsWith(buildPrefix)
        ? !!data.builds?.outputs?.includes(path.slice(buildPrefix.length))
        : !fileTab(path) || !!pathFor(data, path);
  for (const t of layout.tabs) {
    if (!valid(t.path)) {
      if (t.path === preview) {
        for (const pane of next.panes)
          if (pane.tab === t.id) next = closePane(next, pane.id);
      }
      next = closeTab(next, t.id);
    }
  }
  return mapSavedTabs(next, (path) => (valid(path) ? path : null));
}

// Prefer the other half of the existing split. Keep the initiating pane active:
// the word selected by the double-click must remain available for copying.
export function counterpart(
  layout: Layout,
  origin: string,
  path: string,
  data,
  preferred: string,
) {
  const from = layout.panes.findIndex((p) => p.id === origin);
  const ordered = layout.panes
    .map((p, i) => ({
      i,
      id: p.id,
      path: panePath(layout, p),
      distance: p.id === preferred ? -1 : Math.abs(i - from),
    }))
    .sort((a, b) => a.distance - b.distance);
  const visible = ordered.find((p) => p.path === path);
  if (visible) return { layout, slot: visible.id };
  const toSource = fileTab(path);
  const editor =
    toSource && ordered.find((p) => isTeX(pathFor(data, p.path) || ""));
  const next = openFile(
    { ...layout, active: editor ? editor.i : from },
    path,
    !editor,
    !editor && toSource, // Place a new source pane before the PDF.
  );
  const slot = next.panes[next.active].id;
  return {
    layout: { ...next, active: next.panes.findIndex((p) => p.id === origin) },
    slot,
  };
}

// TeX / Split / PDF are shortcuts for arranging regular tabs. They never discard
// an open document or its group, and leave unrelated splits alone in Split mode.
export function arrange(layout: Layout, view: string, file: string) {
  let next = layout;
  const show = (path: string, side = false) => {
    const slot = next.panes.findIndex((pane) => panePath(next, pane) === path);
    if (slot >= 0) next = { ...next, active: slot };
    else next = openFile(next, path, side);
  };
  if (view === "both") {
    if (file) show(file, !!panePath(next) && panePath(next) !== preview);
    const from = next.panes[next.active].id;
    show(preview, !!file);
    return { ...next, active: next.panes.findIndex((p) => p.id === from) };
  }
  if (view === "pdf") show(preview);
  else if (file) show(file);
  const keep = next.panes[next.active].id;
  for (const pane of next.panes) {
    if (
      pane.id !== keep &&
      (view === "pdf" || panePath(next, pane) === preview)
    )
      next = closePane(next, pane.id);
  }
  return next;
}

export function restoreWriting(
  key: string,
  data: any,
  view: string,
  draft?: string,
) {
  const saved = JSON.parse(localStorage.getItem(key + "-tabs") || "{}");
  const files = (Object.values(data.files) as any[]).map((f) => f.id);
  const resume = files.includes(saved.current)
    ? saved.current
    : data.targets.find((t) => t.id === data.active)?.resource ||
      files[0] ||
      "";
  let layout = validFiles(readWritingLayout(key + "-workspace"), data);
  if (!localStorage.getItem(key + "-workspace")) {
    for (const id of saved.tabs || [])
      if (files.includes(id)) layout = openFile(layout, id);
    if (resume) layout = openFile(layout, resume);
    if (data.builds?.pdf) layout = arrange(layout, view, resume);
  }
  if (draft && !layout.panes.some((p) => panePath(layout, p) === draft))
    layout = openFile(layout, draft);
  return layout;
}
