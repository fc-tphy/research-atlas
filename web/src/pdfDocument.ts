import { getDocument, GlobalWorkerOptions, PDFWorker } from "pdfjs-dist";
import workerURL from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerURL;

// Keep Retina rendering within a per-page bitmap budget, including at 4×
// zoom. This only limits backing pixels, never page size or link geometry.
export function pdfPixelRatio(view: { width: number; height: number }) {
  return Math.min(
    Math.max(1.5, devicePixelRatio || 1),
    2.5,
    Math.sqrt(12_000_000 / (view.width * view.height)),
    8192 / Math.max(view.width, view.height),
  );
}

// Render the initial page straight into its hidden display canvas. Only a
// resize or a page change needs a second buffer to keep the old pixels visible.
export function pdfFrame(surface: HTMLCanvasElement, width: number, height: number) {
  const bitmap = surface.width ? document.createElement("canvas") : surface;
  bitmap.width = width;
  bitmap.height = height;
  return bitmap;
}

export function publishPdfFrame(surface: HTMLCanvasElement, frame: HTMLCanvasElement) {
  if (frame === surface) return;
  if (surface.width !== frame.width) surface.width = frame.width;
  if (surface.height !== frame.height) surface.height = frame.height;
  surface.getContext("2d", { alpha: false, willReadFrequently: true }).drawImage(frame, 0, 0);
  frame.width = frame.height = 0;
}

// All PDF surfaces need the same offline image decoders and font resources.
export function openPdf(url: string, worker?: PDFWorker, data?: ArrayBuffer) {
  return getDocument({
    worker,
    ...(data ? { data } : { url }),
    isEvalSupported: false,
    useSystemFonts: true,
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
    iccUrl: "/pdfjs/iccs/",
  });
}

// Readers and inline quotations from the same source share the live document.
// Let PDF.js finish opening its stream before destroying it. Cancelling the
// worker during its initial fetch can race the browser reader when changing tabs.
type Source = {
  file: Pick<ReturnType<typeof openPdf>, "promise" | "destroy">;
  worker: PDFWorker;
  ready: boolean;
  users: number;
  warm: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
const openSources = new Map<string, Source>();
const idle = new Map<string, Source>();
const idleMs = 12_000;
// Leave a short window to go through a script and back to the PDF. After
// leaving every reader, don't hold an entire comparison worker for 12 s.
const decoderGraceMs = 3_000;
// Only an empty worker is reused, never the document, URL, text, session
// or annotations. Simultaneous readers keep independent workers.
let spare: PDFWorker | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
let inactive: ReturnType<typeof setTimeout> | undefined;
let comparisonUntil = 0;

// When a PDF comparison passes briefly through an editor, both workers
// can be idle. Keep the one that just finished for a single short handoff
// instead of destroying it and starting another during the next paint.
let returning: PDFWorker | undefined;
let returnTimer: ReturnType<typeof setTimeout> | undefined;
function takeReturning() {
  const worker = returning;
  returning = undefined;
  clearTimeout(returnTimer);
  return worker;
}
function dropReturning() {
  takeReturning()?.destroy();
}

function expireDecoder(after: number) {
  clearTimeout(expiry);
  expiry = setTimeout(releaseSpare, Math.max(after, comparisonUntil - performance.now()));
}

function releaseSpare() {
  clearTimeout(expiry);
  spare?.destroy();
  spare = undefined;
}

// Starting a cold module worker can add several frames to a tab switch.
// Prime just the decoder for an open set of PDF tabs, never the documents.
// Share the existing spare slot and release it on inactivity or hide.
export function primePdfDecoder(comparing = false) {
  if (document.hidden) return;
  // A comparison can pass through a notebook or a script for several
  // seconds. Reuse the spare decoder for that gap, without pinning
  // the original document or refreshing the timer on pointer movement.
  if (comparing) {
    comparisonUntil = performance.now() + idleMs;
    if (spare) expireDecoder(idleMs);
  }
  if (spare || returning || idle.size || openSources.size > 1) return;
  const worker = new PDFWorker();
  spare = worker;
  expireDecoder(3_000);
  void worker.promise.catch(() => {
    if (spare === worker) releaseSpare();
  });
}

function nextWorker() {
  const resumed = takeReturning();
  if (resumed) return resumed;
  if (spare) {
    const worker = spare;
    spare = undefined;
    clearTimeout(expiry);
    return worker;
  }
  // When leaving A for C with B already idle, B would be evicted when A
  // is released. Transfer B's decoder now instead of starting a third one.
  // Each PDF.js loading task owns a separate transport and document ID.
  const victim = idle.entries().next().value;
  if (victim) {
    const [url, entry] = victim;
    if (!entry.users && entry.ready && !entry.worker.destroyed) {
      clearTimeout(entry.timer);
      idle.delete(url);
      openSources.delete(url);
      void entry.file.destroy().catch(() => {});
      return entry.worker;
    }
  }
  return new PDFWorker();
}

// Overlap a small original's transfer with worker startup. Project files can
// be replaced between stat and GET, so also check the actual response size.
export const smallLimit = 2 * 1024 ** 2;
// A return to an editable PDF must re-read the actual bytes, even if its
// inode and timestamps match. Hash in parallel with the worker transfer.
const originals = new WeakMap<Awaited<ReturnType<typeof openPdf>["promise"]>, string>();
export function projectRevision(doc: Awaited<ReturnType<typeof openPdf>["promise"]>) {
  return originals.get(doc);
}

function readSmallOriginal(url: string, worker: PDFWorker, original?: ArrayBuffer): Source["file"] {
  const abort = new AbortController();
  let task: ReturnType<typeof openPdf> | undefined;
  const promise = (async () => {
    const project = url.startsWith("/api/v1/research-space/");
    let data = original;
    if (!data) {
      const response = await fetch(url, { signal: abort.signal, cache: "no-store" });
      if (!response.ok) throw Error((await response.json().catch(() => null))?.detail || response.statusText);
      if (project && !(Number(response.headers.get("content-length") ?? Infinity) < smallLimit)) {
        void response.body?.cancel().catch(() => {});
        abort.signal.throwIfAborted();
        task = openPdf(url, worker);
        return task.promise;
      }
      data = await response.arrayBuffer();
    }
    abort.signal.throwIfAborted();
    const digest = project && crypto.subtle?.digest("SHA-256", data).catch(() => null);
    task = openPdf(url, worker, data);
    if (digest) {
      void Promise.all([task.promise, digest]).then(([doc, hash]) => {
        if (hash) originals.set(doc, url + "#" + new Uint8Array(hash).join("."));
      }).catch(() => {});
    }
    return task.promise;
  })();
  return {
    promise,
    async destroy() {
      abort.abort();
      await task?.destroy();
    },
  };
}

function createSource(url: string, size?: number, original?: ArrayBuffer): Source {
  const worker = nextWorker();
  try {
    const file = size && size > 0 && size < smallLimit &&
      (url.startsWith("/api/v1/assets/") || url.startsWith("/api/v1/research-space/"))
      ? readSmallOriginal(url, worker, original) : openPdf(url, worker);
    const entry = { file, worker, users: 0, warm: false, ready: false };
    void file.promise.then(
      () => {
        entry.ready = true;
      },
      () => {},
    );
    return entry;
  } catch (error) {
    worker.destroy();
    throw error;
  }
}

function dispose(url: string, entry: Source) {
  if (entry.users || openSources.get(url) !== entry) return;
  clearTimeout(entry.timer);
  idle.delete(url);
  openSources.delete(url);
  const { worker } = entry;
  void entry.file.destroy().then(
    () => {
      if (document.hidden || !entry.ready || worker.destroyed) {
        worker.destroy();
        return;
      }
      if (spare) {
        if (!returning && !openSources.size && comparisonUntil > performance.now() &&
            url.startsWith("/api/v1/research-space/")) {
          returning = worker;
          returnTimer = setTimeout(dropReturning, 600);
        } else worker.destroy();
        return;
      }
      spare = worker;
      // A comparison may briefly pass through a code or notebook tab. Keep
      // only the emptied decoder warm, with the same deadline in both cases.
      expireDecoder(openSources.size ? 4_000 : decoderGraceMs);
    },
    () => worker.destroy(),
  );
}

// Only stable library URLs get a short LRU window for switching tabs. Never
// retain generated previews, editable project files or standalone quotations.
export function acquireSourceFile(url: string, keepWarm = false, size?: number, original?: ArrayBuffer) {
  const existing = openSources.get(url);
  const entry = existing ?? createSource(url, size, original);
  clearTimeout(inactive);
  openSources.set(url, entry);
  clearTimeout(entry.timer);
  idle.delete(url);
  entry.warm ||= keepWarm;
  entry.users++;
  let released = false;
  return {
    file: entry.file,
    release() {
      if (released) return;
      released = true;
      if (--entry.users) return;
      // Retain a recently used page while switching between PDFs. After
      // leaving all readers, release decoded pages and their workers sooner.
      clearTimeout(inactive);
      inactive = setTimeout(() => {
        for (const source of openSources.values()) if (source.users) return;
        comparisonUntil = 0;
        if (spare) expireDecoder(decoderGraceMs);
        for (const [key, source] of idle) dispose(key, source);
      }, 1_500);
      // A stalled initial fetch must not retain a worker forever after its
      // last tab closes. Reopening cancels this timer, even during loading.
      // An abandoned download may finish after a newer document. Dispose
      // it then, without evicting the user's last fully displayed tab.
      const superseded = !entry.ready;
      const pending = entry.timer = setTimeout(() => dispose(url, entry), idleMs);
      void entry.file.promise.then(
        () => {
          if (entry.users || entry.timer !== pending || openSources.get(url) !== entry || idle.has(url))
            return;
          if (superseded || document.hidden || !entry.warm) return dispose(url, entry);
          idle.set(url, entry);
          if (idle.size > 1) {
            const oldest = idle.entries().next().value;
            if (oldest) dispose(oldest[0], oldest[1]);
          }
        },
        () => dispose(url, entry),
      );
    },
  };
}


// Release decoders for closed tabs when the Mac window is hidden. Live
// readers, in-flight quotations and active computation stay untouched.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  comparisonUntil = 0;
  dropReturning();
  releaseSpare();
  for (const [url, source] of idle) dispose(url, source);
});
