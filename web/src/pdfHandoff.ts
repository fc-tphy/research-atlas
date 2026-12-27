import type { PDFPageProxy, PageViewport } from "pdfjs-dist";

export type PageText = PromiseSettledResult<Awaited<ReturnType<PDFPageProxy["getTextContent"]>>>;
type Rendered = {
  page: PDFPageProxy;
  view: PageViewport;
  textResult: PageText;
  links: any[];
  bitmap: HTMLCanvasElement;
};

// Reuse detached pixels for a quick A → B → A. A library comparison must
// not consume the research return frame. Both together fit within the
// backing-store budget of a single fully zoomed page.
const published = new WeakMap<HTMLCanvasElement, Omit<Rendered, "bitmap" | "page"> & {
  owner: WeakRef<PDFPageProxy>;
  revisited: boolean;
}>();
const seen = new WeakSet<PDFPageProxy>();
let recent: HTMLCanvasElement | undefined;
let timer: ReturnType<typeof setTimeout>;
let project: { bitmap: HTMLCanvasElement; revision: string; rotation: number; scale: number; until: number } | undefined;
let projectTimer: ReturnType<typeof setTimeout>;
const area = (c?: HTMLCanvasElement) => c ? c.width * c.height : 0;
const combinedLimit = 12_000_000;
// A small, parsed first page can outlive its much larger bitmap. The key
// includes the folder, URL and a digest of the newly read bytes. Never keep
// the document, its worker, DOM, live selection, links or AI context here.
let projectText: { revision: string; text: PageText } | undefined;
let textTimer: ReturnType<typeof setTimeout>;

function forgetText() {
  clearTimeout(textTimer);
  projectText = undefined;
}

export function takeProjectText(revision?: string) {
  if (!revision || document.hidden || projectText?.revision !== revision) return;
  const result = projectText.text;
  forgetText();
  return result;
}

export function rememberPage(surface: HTMLCanvasElement, frame: Rendered) {
  const { page, view, textResult, links } = frame;
  published.set(surface, {
    owner: new WeakRef(page), view, textResult, links,
    revisited: seen.has(page),
  });
  seen.add(page);
}

function release() {
  clearTimeout(timer);
  if (recent) recent.width = recent.height = 0;
  recent = undefined;
}

function releaseProject(take = false) {
  clearTimeout(projectTimer);
  document.removeEventListener("click", onNavigate, true);
  if (project && !take) project.bitmap.width = project.bitmap.height = 0;
  project = undefined;
}

// A user comparing tabs can pass through several desks before returning.
// Scrolling, typing, mouse movement and background work never renew this.
function onNavigate(event: MouseEvent) {
  if (!project || !(event.target instanceof Element) ||
      !event.target.closest(".rs-tab, .read-tab, #workspace-navigation")) return;
  clearTimeout(projectTimer);
  projectTimer = setTimeout(releaseProject, Math.min(quietMs, project.until - performance.now()));
}
const quietMs = 4_000;

// Only keep the detached first page when leaving the whole desk, never
// on a scroll. It has no live document, links, selection or editor state.
export function leaveProject(surface: HTMLCanvasElement, revision: string, view: PageViewport, text: PageText) {
  if (document.hidden) return false;
  releaseProject();
  forgetText();
  if (text.status === "fulfilled" && text.value.items.length <= 2_000 &&
      Object.keys(text.value.styles).length <= 128 &&
      text.value.items.reduce((n, i) => n + ("str" in i ? i.str.length : 0), 0) <= 64_000) {
    projectText = { revision, text };
    textTimer = setTimeout(forgetText, 30_000);
  }
  if (area(surface) > 8_000_000) return false;
  if (area(surface) + area(recent) > combinedLimit) release();
  published.delete(surface);
  surface.remove();
  project = { bitmap: surface, revision, rotation: view.rotation, scale: view.scale, until: performance.now() + 20_000 };
  document.addEventListener("click", onNavigate, true);
  projectTimer = setTimeout(releaseProject, quietMs);
  return true;
}

export function returnToProject(revision: string, view: PageViewport, width: number, height: number) {
  if (!project) return;
  const { bitmap } = project;
  const exact = !document.hidden && project.revision === revision &&
    bitmap.width === width && bitmap.height === height &&
    project.rotation === view.rotation && project.scale === view.scale;
  releaseProject(exact);
  if (exact) return bitmap;
}

// Electron pauses timers when the window is hidden. Drop the detached
// bitmap immediately instead of retaining it until the window returns.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    forgetText();
    releaseProject();
    release();
  }
});
export function retireSurface(surface: HTMLCanvasElement, allowReuse: boolean) {
  // Holding a full Retina canvas during a sweep of unrelated tabs retains
  // compositor resources. Only keep pages previously revisited, even
  // for rapid comparisons. Never keep an extra canvas on a first viewing.
  const source = published.get(surface);
  if (document.hidden || !allowReuse || !source?.revisited ||
      surface.width * surface.height > 8_000_000) {
    published.delete(surface);
    surface.width = surface.height = 0;
    return;
  }
  release();
  if (area(surface) + area(project?.bitmap) > combinedLimit) releaseProject();
  recent = surface;
  timer = setTimeout(release, 1200);
}

// A reservation is only a hint. Leave the pixels in the cache until the
// mounted reader can verify its actual viewport, even on a cancelled click.
export function peekSurfaceText(page: PDFPageProxy) {
  const hit = recent && published.get(recent);
  if (hit?.owner.deref() === page && hit.textResult.status === "fulfilled") return hit.textResult;
}

export function takeSurface(page: PDFPageProxy, view: PageViewport, width: number, height: number) {
  const bitmap = recent;
  const hit = bitmap && published.get(bitmap);
  if (!hit) return null;
  clearTimeout(timer);
  recent = undefined;
  published.delete(bitmap);
  const same = bitmap.width === width && bitmap.height === height &&
    hit.owner.deref() === page && hit.textResult.status === "fulfilled" &&
    hit.view.rotation === view.rotation && hit.view.scale === view.scale;
  if (!same) {
    bitmap.width = bitmap.height = 0;
    return null;
  }
  return { bitmap, page, view, textResult: hit.textResult, links: hit.links };
}
