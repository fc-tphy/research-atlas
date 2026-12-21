import { useEffect, useRef, useState } from "react";
import { api, type Row } from "./shared";
import { t } from "./locale";
import type { RemoteDocuments } from "./remoteDocuments";
import type { SourceCell } from "./researchCells";
import type { EntryAction } from "./workspaceUI";
import type { EditorView } from "@codemirror/view";

export type ExecutionBlock = { from: number; to: number; language: string };

export type RunTarget = {
  mode: "all" | "cells" | "cell" | "selection" | "line" | "blocks";
  index?: number;
  indices?: number[];
  linked?: boolean;
  decoded?: string;
  block?: ExecutionBlock;
  blocks?: (ExecutionBlock & { index: number; decoded?: string })[];
  range?: { from: number; to: number };
};

// Keep the clicked boundary even when it is a Markdown, empty or folded cell.
// Capture the indices once, at menu open, in the displayed order.
export function cellRangeActions(
  at: number, code: number[], disabled: boolean,
  run: (indices: number[]) => void, suffix = "",
): EntryAction[] {
  const action = (label: string, indices: number[]): EntryAction => ({
    label: t(label) + suffix,
    disabled: disabled || !indices.length,
    run: () => { if (indices.length) run(indices); },
  });
  const below = code.filter(i => i > at);
  return [
    action("运行上方所有单元", code.filter(i => i < at)),
    ...(code.includes(at) ? [action("运行当前及下方单元", [at, ...below])] : []),
    action("运行下方所有单元", below),
  ];
}

export function lineRangeActions(view: EditorView, disabled: boolean,
  run: (target: RunTarget) => void): EntryAction[] {
  const doc = view.state.doc;
  const line = doc.lineAt(view.state.selection.main.head);
  // Avoid materializing the whole file three times while opening a menu.
  const hasCode = (from: number, to: number) => {
    if (from >= to) return false;
    const chunks = doc.iterRange(from, to);
    while (!chunks.next().done) if (/\S/.test(chunks.value)) return true;
    return false;
  };
  const action = (label: string, from: number, to: number): EntryAction => ({
    label: t(label),
    disabled: disabled || !hasCode(from, to),
    run: () => run({mode: "selection", range: {from, to}}),
  });
  return [
    action("运行上方所有行", 0, Math.max(0, line.from - 1)),
    action("从当前行运行到末尾", line.from, doc.length),
    action("运行下方所有行", Math.min(line.to + 1, doc.length), doc.length),
  ];
}

export type CellPreview = {
  index: number;
  id?: string;
  source: string;
  count: number | null;
  outputs: any[];
  resources?: Row;
};

export function readNotebook(text: string) {
  try {
    const n = JSON.parse(text);
    return n?.nbformat === 4 &&
      Array.isArray(n.cells) &&
      n.cells.every(
        (c) =>
          c &&
          ["raw", "markdown", "code"].includes(c.cell_type) &&
          (typeof c.source === "string" ||
            (Array.isArray(c.source) &&
              c.source.every((s) => typeof s === "string"))),
      )
      ? n
      : null;
  } catch {
    return null;
  }
}

// Outputs may arrive while the author is editing. Rebase only an output-only disk change.
export function withNotebookOutputs(
  base: string,
  draft: string,
  disk: string,
): string | null {
  const old = readNotebook(base),
    local = readNotebook(draft),
    latest = readNotebook(disk);
  if (!old || !local || !latest) return null;
  const clean = (book) =>
    JSON.stringify({
      ...book,
      cells: book.cells.map(({ outputs, execution_count, ...cell }) => cell),
    });
  if (clean(old) !== clean(latest)) return null;
  const byId = new Map(local.cells.filter((c) => c.id).map((c) => [c.id, c]));
  latest.cells.forEach((cell, i) => {
    const here: any = cell.id ? byId.get(cell.id) : local.cells[i];
    if (
      cell.cell_type !== "code" ||
      here?.cell_type !== "code" ||
      [here.source].flat().join("") !== [cell.source].flat().join("")
    )
      return;
    if (
      JSON.stringify([old.cells[i].outputs, old.cells[i].execution_count]) !==
      JSON.stringify([cell.outputs, cell.execution_count])
    ) {
      here.outputs = cell.outputs;
      here.execution_count = cell.execution_count;
    }
  });
  return JSON.stringify(local, null, 1) + "\n";
}

export function sourceSpans(cells: SourceCell[], text: string) {
  // Convert raw offsets to CodeMirror's UTF-16 offsets in a single pass.
  // The visual order of Pluto cells need not match their order on disk.
  if (!cells.length || !text.includes("\r\n")) return cells;
  const offsets = [...new Set(cells.flatMap(c => [c.from, c.to]))].sort((a, b) => a - b);
  const positions = new Map<number, number>();
  let removed = 0, next = text.indexOf("\r\n");
  for (const p of offsets) {
    while (next >= 0 && next + 1 < p) {
      removed++;
      next = text.indexOf("\r\n", next + 2);
    }
    positions.set(p, p - removed);
  }
  return cells.map(c => ({from: positions.get(c.from)!, to: positions.get(c.to)!}));
}

const changes = new EventTarget();
const inProgress = (job?: Row) =>
  job && ["queued", "running", "stopping"].includes(job.status);

export function useResearchExecution({
  prefix,
  remote,
  path,
  folderKey,
  enabled,
  save,
  getDraft,
  finish,
  showRun,
  reload,
  fail,
}: {
  prefix: string;
  remote?: RemoteDocuments;
  path: string;
  folderKey: string;
  enabled: boolean;
  save: () => Promise<string | false>;
  getDraft: () => string;
  finish: (job: Row) => Promise<void>;
  showRun: (id: string, inline?: boolean) => void;
  reload: () => void;
  fail: (error: string) => void;
}) {
  const endpoint = prefix + "/file-execution";
  const scope =
    endpoint + "?" + new URLSearchParams({ path, folder_key: folderKey });
  const [state, setState] = useState<{
    kernel?: Row;
    job?: Row;
    preview_pdf?: string;
  }>({});
  const [sending, setSending] = useState(false);
  const requestedJob = useRef("");
  const gate = useRef(false),
    done = useRef("");
  const latest = useRef({ finish, fail, getDraft });
  latest.current = { finish, fail, getDraft };
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: number,
      seq = 0;
    let progressJob = "",
      revision = 0,
      retries = 0;
    // Index source strings once per draft instead of decoding every plot on
    // each progress poll. Drop the index when results stop streaming.
    let indexedDraft = "";
    let sources = new Map<string, string>();
    let previews: Record<string, CellPreview> = {};
    let saved: Record<string, CellPreview> = {};
    async function matchCells(
      rows: Row[],
      updates: Record<string, CellPreview>,
    ) {
      if (!rows.length) return;
      const draft = latest.current.getDraft();
      if (indexedDraft !== draft) {
        const cells = readNotebook(draft)?.cells || [];
        sources.clear();
        cells.forEach((cell, index) => {
          if (cell.cell_type !== "code") return;
          const source = [cell.source].flat().join("");
          if (cell.id) sources.set("id:" + cell.id, source);
          sources.set("index:" + index, source);
        });
        indexedDraft = draft;
      }
      await Promise.all(
        rows.map(async (row) => {
          const source = sources.get(
            row.id ? "id:" + row.id : "index:" + row.index,
          );
          if (source == null) return;
          const hash = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(source),
          );
          if (
            Array.from(new Uint8Array(hash), (n) =>
              n.toString(16).padStart(2, "0"),
            ).join("") === row.source_hash
          )
            updates[row.id ? "id:" + row.id : "index:" + row.index] = {
              ...row,
              source,
            } as CellPreview;
        }),
      );
    }
    const check = async () => {
      clearTimeout(timer);
      const version = ++seq;
      try {
        const cursor = progressJob
          ? "&after_job=" +
            encodeURIComponent(progressJob) +
            "&after=" +
            revision
          : "";
        const next = remote ? await remote.call("execution",{path,after_job:progressJob,after:revision}) : await api(
          scope + cursor,
          "GET",
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted || version !== seq) return;
        if (next.kernel_error) latest.current.fail(next.kernel_error);
        const progress = next.job?.progress;
        if (progress) {
          const updates =
            progressJob !== next.job.id
              ? {}
              : progress.cells.length
                ? { ...previews }
                : previews;
          if (progress.cells.length) {
            await matchCells(progress.cells, updates);
            if (controller.signal.aborted || version !== seq) return;
          }
          progressJob = next.job.id;
          revision = progress.revision;
          previews = updates;
          next.job.previews = previews;
          delete progress.cells;
        }
        if (next.job && !inProgress(next.job) && done.current !== next.job.id) {
          await latest.current.finish(next.job);
          if (controller.signal.aborted || version !== seq) return;
          done.current = next.job.id;
        }
        if (next.job?.cell_usage) {
          const records = {};
          await matchCells(next.job.cell_usage, records);
          if (controller.signal.aborted || version !== seq) return;
          saved = records;
          delete next.job.cell_usage;
        }
        if (next.job) next.job.samples = saved;
        retries = 0;
        if (!inProgress(next.job)) {
          indexedDraft = "";
          sources.clear();
          previews = {};
          progressJob = "";
          revision = 0;
        }
        setState((old) =>
          old.job?.id === next.job?.id &&
          old.job?.status === next.job?.status &&
          old.job?.cell_index === next.job?.cell_index &&
          old.job?.error === next.job?.error &&
          old.job?.progress?.revision === next.job?.progress?.revision &&
          old.kernel?.id === next.kernel?.id &&
          old.kernel?.starting === next.kernel?.starting &&
          old.preview_pdf === next.preview_pdf
            ? old
            : next,
        );
        if (
          version === seq &&
          !controller.signal.aborted &&
          (inProgress(next.job) || next.kernel?.starting)
        )
          timer = window.setTimeout(check, 340);
      } catch (e) {
        if (controller.signal.aborted || version !== seq) return;
        if (
          e instanceof TypeError ||
          e instanceof SyntaxError ||
          e.status >= 500
        ) {
          // Retry only the status read. Never resubmit a calculation.
          retries++;
          timer = window.setTimeout(
            check,
            Math.min(8000, 500 * 2 ** Math.min(4, retries - 1)),
          );
          if (retries !== 3) return;
        }
        latest.current.fail(e.message);
      }
    };
    check();
    changes.addEventListener(scope, check);
    window.addEventListener("focus", check);
    return () => {
      ++seq;
      clearTimeout(timer);
      controller.abort();
      changes.removeEventListener(scope, check);
      window.removeEventListener("focus", check);
    };
  }, [scope, enabled]);
  const notify = () => changes.dispatchEvent(new Event(scope));
  async function perform(fn: () => Promise<boolean | void>) {
    if (gate.current) return false;
    gate.current = true;
    setSending(true);
    try {
      return (await fn()) !== false;
    } catch (e) {
      fail(e.message);
      return false;
    } finally {
      gate.current = false;
      setSending(false);
      notify();
    }
  }
  const control = (
    op: string,
    runtime?: string,
    cellIndex?: number,
    family?: string,
  ) =>
    perform(async () => {
      if (remote) {
        await remote.call("kernel", {path, action:op,kernel:state.kernel?.id,job:state.job?.id,
          ...remote.launch(path,family || (state.kernel?.wolfram?"wolfram":"jupyter"),true)});
        return;
      }
      await api(endpoint, "PUT", {
        op,
        path,
        folder_key: folderKey,
        session: state.kernel?.id,
        runtime,
        job: state.job?.id,
        cell_index: cellIndex,
        family,
      });
    });
  const run = (
    target: RunTarget | null,
    selectedRuntime?: Row | (() => Promise<Row | undefined>),
    inlineOutput = false,
    render?: "html" | "pdf",
  ) =>
    perform(async () => {
      const original = getDraft();
      const runtime = typeof selectedRuntime === "function" ? await selectedRuntime() : selectedRuntime;
      if (typeof selectedRuntime === "function" && !runtime) return false;
      if (original !== getDraft()) throw new Error(t("代码已更改，请重新运行"));
      const revision = await save();
      if (!revision) return false;
      if (original !== getDraft()) throw new Error(t("代码已更改，请重新运行"));
      const notebook = path.toLowerCase().endsWith(".ipynb");
      const block = target?.block ?? target?.blocks?.[0];
      const interactive =
        target &&
        (notebook ||
          runtime?.kind === "kernel" ||
          runtime?.family === "wolfram" ||
          ((/\.pyw?$/i.test(path) || block?.language === "python") &&
            runtime?.kernel_version));
      const inline = Boolean((notebook && target) || (inlineOutput &&
        (target?.block || (target?.blocks && interactive))));
      if (remote) {
        const language=render ? (/\.qmd$/i.test(path)?"quarto":"r") : notebook?"jupyter":block?.language||runtime?.family;
        const fields=remote.launch(path,language,Boolean(target&&(notebook||language==="python"||language==="wolfram")));
        const job=await remote.call("evaluate",{...fields,path,revision,target,render});
        requestedJob.current=job.id;
        setState(old=>({...old,kernel:job.kernel||old.kernel,job:{id:job.id,status:"queued",cell_index:target?.index,samples:old.job?.samples}}));
        showRun(job.id,inline);
        return;
      }
      const kernel = interactive
        ? await api(endpoint, "PUT", {
            op: "start",
            path,
            folder_key: folderKey,
            runtime: runtime?.id,
            family: runtime?.family,
          })
        : null;
      const job = await api(prefix + "/runs", "POST", {
        path,
        folder_key: folderKey,
        revision,
        target,
        kernel_session: kernel?.id,
        render,
      });
      requestedJob.current = job.id;
      setState((old) => ({
        ...old,
        kernel: kernel || state.kernel,
        job: {
          id: job.id,
          status: "queued",
          cell_index: target?.index,
          samples: old.job?.samples,
        },
      }));
      showRun(job.id, inline);
      reload();
    });
  return {
    ...state,
    requestedJob,
    sending,
    running: Boolean(inProgress(state.job)),
    control,
    run,
  };
}
