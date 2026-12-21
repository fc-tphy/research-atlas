import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { kernelEnvironment, kernelsByEnvironment, runtimeTitle } from "./researchKernels";
import type { Row } from "./shared";

// Share only runtime menu metadata, never notebook cells, session tokens or connection files.
const changes = new EventTarget();
const surfaces: {file?: Row; dialog?: Row} = {};
let activeFile: {project: string; path: string; family: string; embedded?: string} | undefined;
function subscribe(notify: () => void) {
  changes.addEventListener("change", notify);
  return () => changes.removeEventListener("change", notify);
}
function describe(row?: Row) {
  if (!row) return undefined;
  const id = row.choice_id || row.id;
  const spec = id?.startsWith("kernelspec:");
  const live = row.kind === "live";
  return {
    label: runtimeTitle(row), kind: row.kind, source: live ? "external session" : spec ? "kernel.json"
      : row.custom ? "user profile" : id?.startsWith("venv-kernel:") ? "environment ipykernel" : "detected",
    merged_sources: row.merged_sources, available: row.available, reason: row.unavailable_reason,
    version: row.version, language: row.version_language || row.language,
    kernel_version: row.kernel_version, kernel_implementation: row.kernel_implementation,
    environment: !live && row.family === "jupyter" ? kernelEnvironment(row) : row.venv,
    executable: live ? undefined : row.wolfram_kernel || row.binary || (!spec ? row.target : undefined),
    specification: spec ? row.target : undefined,
  };
}

export function useRuntimeSurface(enabled: boolean, project: string, path: string, family: string,
  data: Row | null, embedded?: string, session?: Row, dialog?: {environment: string; candidate?: Row; dirty: boolean}) {
  const slot = dialog ? "dialog" : "file";
  // Opening Packages must not depend on a background runtime scan finishing.
  useLayoutEffect(() => {
    if (slot !== "file" || !enabled || !family) return;
    const entry = { project, path, family, embedded };
    activeFile = entry;
    return () => { if (activeFile === entry) activeFile = undefined; };
  }, [enabled, slot, project, path, family, embedded]);
  const effective = data?.effective?.[family];
  const chosen = dialog ? dialog.candidate : effective;
  const environment = dialog?.environment ?? kernelEnvironment(effective);
  const enabledRow = chosen?.choice_id || chosen?.id;
  const options: Row[] = family === "jupyter" ? kernelsByEnvironment(data).get(environment) || [] : data?.choices?.[family] || [];
  const value = enabled && family && data?.choices?.[family] ? JSON.stringify({
    project, path, family, scope: path ? "file" : "global", embedded,
    setting: data.overrides?.[family] ? "file" : data.defaults?.[family] ? "default"
      : family === "jupyter" && embedded ? "notebook metadata" : "auto",
    effective: describe(effective), menu_open: !!dialog, unapplied: dialog?.dirty,
    selected: dialog?.dirty ? describe(chosen) : undefined,
    environment: family === "jupyter" && chosen?.kind !== "live" ? environment : undefined,
    menu: options.map((r) => ({...describe(r), selected: r.id === enabledRow})),
    session: session ? {owned: session.owned, executable: session.executable, specification: session.specification,
      label: session.label, active: true} : undefined,
  }) : "";
  useEffect(() => {
    if (!value) return;
    const entry = JSON.parse(value);
    surfaces[slot] = entry;
    changes.dispatchEvent(new Event("change"));
    return () => {
      if (surfaces[slot] === entry) {
        delete surfaces[slot];
        changes.dispatchEvent(new Event("change"));
      }
    };
  }, [slot, value]);
}

// Resolve on click, so a split editor's active file determines the initial
// package view. A temporary choice in that view never updates the runner.
export function packageScope(project?: string) {
  const file = activeFile;
  if (!project || file?.project !== project) return { family: "python" };
  return { family: file.family, path: file.path, kernel: file.embedded };
}

export function useScreenRuntime(project?: string, path?: string) {
  const file = useSyncExternalStore(subscribe, () => surfaces.file);
  const dialog = useSyncExternalStore(subscribe, () => surfaces.dialog);
  if (!project) return undefined;
  const current = file?.project === project && file.path === path ? file : undefined;
  if (dialog?.project === project && (!dialog.path || dialog.path === path))
    return {...dialog, session: dialog.path ? current?.session : undefined};
  return current;
}
