import React from "react";
import { api, apiJson, token, type Row } from "./shared";
import { openFile, type Layout } from "./researchLayout";

function locationQuery(path: string, folder: string) {
  return "?path=" + encodeURIComponent(path) + "&folder_key=" + encodeURIComponent(folder);
}

export function projectFileRoute(prefix: string, path: string, folder: string) {
  return prefix + "/file" + locationQuery(path, folder);
}

export function projectMediaUrl(prefix: string, path: string, folder: string, file?: Row) {
  return "/api/v1/" + prefix + "/media" + locationQuery(path, folder) +
    "&v=" + encodeURIComponent(file?.stamp || "");
}

// A hover may warm the single empty decoder, but never reads the file.
export function warmPdfDecoder(signal?: AbortSignal) {
  void import("./pdfDocument").then(m => {
    if (!signal?.aborted) m.primePdfDecoder();
  }).catch(() => {});
}

// Start a decoder in parallel with the disk read, only for a chosen PDF.
// The server validates the binding and returns its revision and, for small
// PDFs, the bytes in one response. Never put PDF bytes in React state.
export async function readProjectFile(prefix: string, path: string, folder: string,
  signal?: AbortSignal, onStage?: (started: Promise<void>) => void) {
  const url = projectFileRoute(prefix, path, folder);
  if (!/\.pdf$/i.test(path)) return api(url, "GET", undefined, signal);
  const reader = import("./ArticleReader").catch(() => null);
  warmPdfDecoder(signal);
  const response = await fetch("/api/v1/" + url + "&preview=true", {
    headers: { "X-Atlas-Token": token }, signal, cache: "no-store",
  });
  const header = response.ok && response.headers.get("X-Atlas-Pdf");
  const file = header ? JSON.parse(header) : await apiJson(response);
  const module = await reader;
  if (!module || signal?.aborted || document.hidden || file.type !== ".pdf" ||
      !file.stamp || file.path !== path) {
    if (header) void response.body?.cancel().catch(() => {});
    return file;
  }
  // The preview endpoint has already read this small file in full. Hand
  // its bytes to the decoder before resolving the tab's metadata, so the
  // worker can parse while React enters the pane and lays out the toolbar.
  // A large or replaced original still uses the normal media/range path.
  let original: ArrayBuffer | undefined;
  if (header) {
    if (Number(response.headers.get("content-length")) === file.size && file.size < module.pdfPreviewLimit)
      original = await response.arrayBuffer().catch(() => undefined);
    else void response.body?.cancel().catch(() => {});
    if (signal?.aborted || document.hidden) return file;
  }
  const started = module.prepareProjectPdf(projectMediaUrl(prefix, path, folder, file), file.size, original);
  if (header && started) onStage?.(started);
  return file;
}

// Only warm for an actual set of comparisons. Entering the reader may
// consume the catalog's spare, so give the first comparison a spare too.
export function usePdfComparison(enabled: boolean, reading = true) {
  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // Let the pane claim any existing spare before checking whether the
    // next comparison needs one. No work for a transient workspace.
    const timer = window.setTimeout(() => {
      void import("./pdfDocument").then(({primePdfDecoder}) => {
        if (!cancelled) primePdfDecoder(reading);
      }).catch(() => {});
    }, reading ? 24 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [enabled, reading]);
}

// Start I/O in the tab action, never during render. React can keep the previous
// pane intact until the selected document is available. One handoff per desk,
// no long-lived cache: reactivating a file must always recheck the disk.
export function useTabRead(
  layout: Layout,
  key: string,
  route: (path: string) => string,
  load?: (path: string, signal: AbortSignal) => Promise<Row>,
) {
  type Read = {
    path: string;
    url: string;
    side: boolean;
    controller: AbortController;
    result: Promise<Row | null>;
  };
  const [request, set] = React.useState<Read | null>(null);
  const pending = React.useRef<Read | null>(null);
  const latest = React.useRef(layout);
  React.useLayoutEffect(() => {
    latest.current = layout;
  }, [layout]);
  React.useLayoutEffect(() => {
    // Reload may interrupt a transition before the regular layout save runs.
    // Persist only the user's open action, never a pending response or draft.
    const save = () => {
      const read = pending.current;
      if (!read) return;
      try {
        localStorage.setItem(
          key,
          JSON.stringify(openFile(latest.current, read.path, read.side)),
        );
      } catch {
        /* The normal on-disk layout remains available. */
      }
    };
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("pagehide", save);
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [key]);
  function consumed() {
    if (!request) return;
    if (pending.current === request) pending.current = null;
    set((old) => (old === request ? null : old));
  }
  function cancel() {
    pending.current?.controller.abort();
    pending.current = null;
    set(null);
  }
  function prepare(path: string, side = false) {
    cancel();
    const url = route(path);
    if (
      !url ||
      layout.panes.some(
        (p) => layout.tabs.find((t) => t.id === p.tab)?.path === path,
      )
    )
      return;
    const controller = new AbortController();
    const result = (load ? load(path, controller.signal) :
      api(url, "GET", undefined, controller.signal)).catch(() => null);
    pending.current = { path, url, result, controller, side };
    set(pending.current);
  }
  const path = layout.tabs.find(
    (t) => t.id === layout.panes[layout.active]?.tab,
  )?.path;
  const initial =
    request && request.path === path && request.url === route(path)
      ? React.use(request.result)
      : null;
  React.useEffect(() => {
    // PdfEntry defers the child's first render until the old editor is
    // captured. Let the mounted PDF claim its metadata before releasing it.
    if (!load || initial?.type !== ".pdf") consumed();
  }, [request, initial]);
  return {
    prepare,
    cancel,
    consumed,
    initial: (name: string) => (name === path ? initial : null),
  };
}
