import React, { useLayoutEffect, useRef, useState } from "react";
import { retireSurface } from "./pdfHandoff";
import { t } from "./locale";

const holdLimit = 450;
const alternateView =
  '[role="alert"],.project-pdf-native,.wa-blank,.rs-image-viewer,.ex-image,.ex-reading,.article-scroll:not(.pdf-scroll)';

function painted(canvas?: HTMLCanvasElement | null) {
  return (
    !!canvas?.width && !!canvas.height && canvas.style.visibility === "visible"
  );
}

// A neighbouring page can finish before the restored page (or the reverse).
// Inspect the mounted render window only, even in a thousand-page document.
function complete(scroll: HTMLElement) {
  const writing = scroll.matches(".wa-pages");
  const canvas = writing ? ".wa-paint > canvas" : ":scope > canvas";
  // During loading the text layer can publish thousands of mutations.
  // Avoid forcing layout while there are still no pixels to hand over.
  const pages = scroll.querySelectorAll<HTMLElement>(writing ? ".wa-sheet" : ".pdf-page");
  if (![...pages].some(page => painted(page.querySelector(canvas)))) return false;
  const viewport = scroll.getBoundingClientRect();
  let visible = false;
  for (const page of pages) {
    const rect = page.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
    if (!painted(page.querySelector(canvas))) return false;
    visible = true;
  }
  return visible;
}

type ScopedPane = HTMLElement & {
  startViewTransition?: (change: () => Promise<void>) => ViewTransition;
};
const pendingWorkspace = new WeakMap<HTMLElement, () => void>();

// Switching workspaces rebuilds the explorer, editors and header portals. The
// first React commit may contain only placeholders. Reuse the compositor's
// last frame during that gap, without keeping old projects or kernels mounted.
export async function showWorkspace(
  shell: ScopedPane | null,
  next: string,
  commit: () => boolean,
  opening?: Promise<unknown>,
) {
  // A superseded target may never mount. Resolve its update callback before
  // the browser queues a second capture behind it.
  if (shell) pendingWorkspace.get(shell)?.();
  if (!shell?.startViewTransition || document.hidden ||
      shell.querySelector("main")?.dataset.page === next) {
    commit();
    return;
  }
  let release: () => void;
  const paint = new Promise<void>((done) => { release = done; });
  pendingWorkspace.set(shell, release);
  let target: HTMLElement | undefined;
  const check = () => {
    const main = target ?? shell.querySelector("main");
    if (!main || main.dataset.page !== next) return;
    // <main> is keyed by workspace. Once it lands, ignore streaming chat,
    // navigation badges and other changes outside the incoming editor.
    if (!target) {
      target = main;
      observer.disconnect();
      observer.observe(main, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ["data-opening", "style", "width", "class"],
      });
    }
    if (main.querySelector('[role="alert"]')) return release();
    if (main.querySelector('.loading,[data-opening="true"],.catalog-loading')) return;
    const readers = main.querySelectorAll<HTMLElement>(".pdf-scroll,.wa-pages");
    if ([...readers].every(complete)) release();
  };
  const observer = new MutationObserver(check);
  let transition: ViewTransition;
  try {
    transition = shell.startViewTransition(async () => {
      // Let completed foreground reads join a single mount, instead of
      // repeatedly laying out an empty desk, then its tree, then its editor.
      // The existing hold limit and a superseding navigation both release it.
      if (opening) await Promise.race([opening, paint]);
      if (!commit()) return;
      observer.observe(shell, { subtree: true, childList: true });
      check();
      await paint;
    });
  } catch {
    pendingWorkspace.delete(shell);
    commit();
    return;
  }
  const timer = window.setTimeout(release, holdLimit);
  transition.ready.then(() => transition.skipTransition(), () => {});
  try {
    await transition.updateCallbackDone;
  } finally {
    if (pendingWorkspace.get(shell) === release) pendingWorkspace.delete(shell);
    observer.disconnect();
    clearTimeout(timer);
  }
}

const PaneContent = React.memo(
  ({ children }: React.PropsWithChildren<{ hold: boolean }>) => <>{children}</>,
  (_, next) => next.hold,
);

// Only capture this reader, never the whole window. Both entry and explicit
// jumps may cross a gap where no visible page has a canvas yet.
function holdPdfPaint(pane: ScopedPane, area: HTMLElement, commit: () => void, ready: () => boolean) {
  if (!pane.startViewTransition || document.hidden || !pane.clientWidth) {
    commit();
    return;
  }
  let finish: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  let cancelled = false;
  let committed = false;
  const apply = () => {
    if (cancelled || committed || !area.isConnected) return;
    committed = true;
    commit();
  };
  const check = () => {
    if (!area.isConnected || area.querySelector('[role="alert"]') || ready()) finish();
  };
  const observer = new MutationObserver(check);
  let transition: ViewTransition;
  try {
    transition = pane.startViewTransition(async () => {
      if (cancelled) return;
      observer.observe(area, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["style", "width", "data-current-page"],
      });
      apply();
      await waiting;
    });
  } catch {
    observer.disconnect();
    apply();
    return;
  }
  const timer = window.setTimeout(finish, holdLimit);
  transition.ready.then(() => transition.skipTransition(), () => {});
  const dispose = () => {
    clearTimeout(timer);
    observer.disconnect();
  };
  transition.finished.then(dispose, () => { dispose(); apply(); });
  return () => {
    cancelled = true;
    dispose();
    finish();
    transition.skipTransition();
  };
}

export function turnPdfPage(scroll: HTMLElement, index: number, change: () => void) {
  const next = scroll.querySelector<HTMLCanvasElement>(
    ':scope > [data-page="' + index + '"] > .pdf-page > canvas',
  );
  if (painted(next) || !scroll.querySelector(".pdf-page > canvas")) {
    change();
    return;
  }
  return holdPdfPaint(scroll, scroll, change, () => complete(scroll));
}

// Going from a table/editor into a PDF has no bitmap to hand over. Let the
// compositor freeze only this pane until the first visible pages are painted.
// The editor unmounts normally. Never clone live inputs or freeze the document.
export function PdfEntry({
  pdf,
  children,
}: React.PropsWithChildren<{ pdf: boolean }>) {
  const marker = useRef<HTMLTemplateElement>(null);
  const [entered, enter] = useState(pdf);
  // Only delay the first commit when crossing into a reader. Further
  // document switches reuse the already-painted canvases in PaneHandoff.
  if (!pdf && entered) enter(false);
  useLayoutEffect(() => {
    if (!pdf || entered) return;
    const pane = marker.current.parentElement;
    const area =
      pane.querySelector<HTMLElement>(":scope > .desk-panes > .desk-center") ||
      pane;
    return holdPdfPaint(pane, area, () => enter(true), () => {
      const views = area.querySelectorAll<HTMLElement>(".pdf-scroll,.wa-pages");
      return views.length ? [...views].every(complete) : !!area.querySelector(alternateView);
    });
  }, [pdf]);
  return (
    <>
      <template ref={marker} />
      <PaneContent hold={pdf && !entered}>{children}</PaneContent>
    </>
  );
}

// The old reader is disposed normally. Move only its already painted, visible
// bitmaps across the short interval before the next reader commits. A hidden
// tab must never own a live document, text layer, editor or selection.
function pages(pane: HTMLElement) {
  const scroll = pane.querySelector<HTMLElement>(".pdf-scroll,.wa-pages");
  if (!scroll) return [];
  const viewport = scroll.getBoundingClientRect();
  const result: {
    canvas: HTMLCanvasElement;
    rect: DOMRect;
    viewport: DOMRect;
    scroll: HTMLElement;
  }[] = [];
  for (const canvas of pane.querySelectorAll<HTMLCanvasElement>(
    ".pdf-page > canvas,.wa-sheet canvas",
  )) {
    if (!painted(canvas)) continue;
    const rect = canvas.getBoundingClientRect();
    if (
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom &&
      rect.right > viewport.left &&
      rect.left < viewport.right
    )
      result.push({ canvas, rect, viewport, scroll });
  }
  return result;
}

export class PaneHandoff extends React.Component<{ target: string }> {
  private marker = React.createRef<HTMLDivElement>();
  private observer?: MutationObserver;
  private deadline = 0;
  private onVisibility = () => {
    if (document.hidden) this.clear();
  };

  private watchLoading() {
    clearTimeout(this.deadline);
    const box = this.marker.current;
    delete box.dataset.waiting;
    // A slow first raster can outlive the compositor's capture window.
    // Keep only the already detached image, clearly marked as temporary,
    // while an actual reader is mounted. Never obscure an editor or error.
    this.deadline = window.setTimeout(() => {
      const pane = box.parentElement;
      if (document.hidden || !pane?.querySelector(".pdf-scroll,.wa-pages") ||
          pane.querySelector('[role="alert"]')) return this.clear();
      box.dataset.waiting = t("打开原件…");
    }, holdLimit);
  }

  getSnapshotBeforeUpdate(prev: { target: string }) {
    if (document.hidden || !this.props.target || prev.target === this.props.target) return null;
    // A fast third click may supersede a half-painted second document.
    // Keep the last complete view until the final destination is ready.
    if (!this.marker.current.hidden) return null;
    const pane = this.marker.current.parentElement;
    const visible = pages(pane);
    if (!visible.length) return null;
    const rect = pane.getBoundingClientRect();
    return visible.map(({ canvas, rect: page, viewport, scroll }) => ({
      background: getComputedStyle(scroll).backgroundColor,
      filterElement:
        scroll.parentElement.querySelector<SVGElement>(".pdf-paper-filter"),
      pageWidth: page.width,
      pageHeight: page.height,
      canvas,
      filter: getComputedStyle(canvas).filter,
      x: page.left - viewport.left,
      y: page.top - viewport.top,
      left: viewport.left - rect.left - pane.clientLeft,
      top: viewport.top - rect.top - pane.clientTop,
      width: viewport.width,
      height: viewport.height,
    }));
  }

  componentDidUpdate(
    prev: { target: string },
    _: unknown,
    snapshot: ReturnType<PaneHandoff["getSnapshotBeforeUpdate"]>,
  ) {
    if (prev.target === this.props.target) return;
    if (!this.props.target) return this.clear();
    if (!this.marker.current.hidden) {
      // The existing observer also follows a superseding destination.
      this.watchLoading();
      return;
    }
    if (!snapshot || snapshot.some((p) => p.canvas.isConnected)) return;
    this.clear();
    const box = this.marker.current;
    const pane = box.parentElement;
    const { left, top, width, height, background, filterElement } = snapshot[0];
    Object.assign(box.style, {
      position: "absolute",
      overflow: "hidden",
      pointerEvents: "none",
      zIndex: "1",
      background,
      left: left + "px",
      top: top + "px",
      width: width + "px",
      height: height + "px",
    });
    if (filterElement && !filterElement.isConnected)
      box.appendChild(filterElement);
    for (const { canvas, x, y, filter, pageWidth, pageHeight } of snapshot) {
      Object.assign(canvas.style, {
        position: "absolute",
        top: y + "px",
        left: x + "px",
        width: pageWidth + "px",
        height: pageHeight + "px",
        filter,
      });
      box.appendChild(canvas);
    }
    box.hidden = false;
    box.dataset.switchHold = "pdf";
    // Errors, non-PDF destinations and superseded switches must all retire it.
    const check = () => {
      const scroll = pane.querySelector<HTMLElement>(".pdf-scroll,.wa-pages");
      if (scroll && complete(scroll)) this.clear(true);
      else if (pane.querySelector('[role="alert"]') || (!scroll && pane.querySelector(
        alternateView + ",.cm-content,.rs-vscode-notebook,.ex-pad,.ex-preview",
      )))
        this.clear();
    };
    // Remove the previous bitmap in the very commit that publishes the
    // replacement pixels. Polling a frame later adds a visible beat.
    this.observer = new MutationObserver(check);
    this.observer.observe(pane, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["style", "width"],
    });
    document.addEventListener("visibilitychange", this.onVisibility);
    this.watchLoading();
    check();
  }

  private clear = (allowReuse = false) => {
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.observer?.disconnect();
    this.observer = undefined;
    clearTimeout(this.deadline);
    const box = this.marker.current;
    if (!box) return;
    for (const canvas of box.querySelectorAll("canvas")) {
      retireSurface(canvas, allowReuse);
      allowReuse = false;
    }
    box.replaceChildren();
    box.hidden = true;
    delete box.dataset.switchHold;
    delete box.dataset.waiting;
  };

  componentWillUnmount() {
    this.clear();
  }
  render() {
    return <div hidden inert aria-hidden="true" ref={this.marker} />;
  }
}
