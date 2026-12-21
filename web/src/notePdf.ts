import { t } from "./locale";

// Render the source page at the scale of the quotation, without rasterizing
// a full page first. The drawing surface never determines its parent's size.
export function notePdf(
  host: HTMLElement,
  url: string,
  pageIndex = 0,
  box = [0, 0, 1, 1],
) {
  function mount() {
    let disposed = false,
      stop = () => {},
      release = () => {};
    async function load() {
      const { acquireSourceFile } = await import("./pdfDocument");
      if (disposed) return;
      const source = acquireSourceFile(url);
      release = source.release;
      const doc = await source.file.promise;
      if (disposed) return;
      const page = await doc.getPage(pageIndex + 1);
      if (disposed) return;
      const unit = page.getViewport({ scale: 1 });
      const [x, y, X, Y] = unit.viewBox;
      const [l, top, r, bottom] = unit.convertToViewportRectangle([
        x + box[0] * (X - x),
        Y - box[1] * (Y - y),
        x + box[2] * (X - x),
        Y - box[3] * (Y - y),
      ]);
      const w = Math.abs(r - l),
        h = Math.abs(bottom - top);
      if (!(w > 0 && h > 0)) throw new Error("Empty source");
      host.style.setProperty("--note-native-width", (w * 96) / 72 + "px");
      host.style.aspectRatio = w + " / " + h;
      let render: ReturnType<typeof page.render>,
        previous = 0,
        frame = 0;
      function draw() {
        if (disposed || !host.clientWidth || !host.clientHeight) return;
        const scale =
          Math.min(host.clientWidth / w, host.clientHeight / h) *
          Math.min(3, devicePixelRatio || 1);
        const width = Math.max(1, Math.round(w * scale));
        if (width === previous) return;
        previous = width;
        render?.cancel();
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = Math.max(1, Math.round(h * scale));
        const task = (render = page.render({
          canvas,
          viewport: page.getViewport({ scale }),
          transform: [
            1,
            0,
            0,
            1,
            -Math.min(l, r) * scale,
            -Math.min(top, bottom) * scale,
          ],
        }));
        task.promise
          .then(() => {
            if (!disposed && task === render) host.replaceChildren(canvas);
          })
          .catch((error) => {
            if (!disposed && task === render) fail(error);
          });
      }
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(draw);
      });
      observer.observe(host);
      stop = () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
        render?.cancel();
      };
      draw();
    }
    function fail(error: unknown) {
      if (
        !disposed &&
        !host.querySelector("canvas") &&
        !/cancel/i.test(String(error))
      ) {
        host.style.aspectRatio = "auto";
        host.textContent = t("无法打开原文片段");
      }
    }
    void load().catch(fail);
    return () => {
      disposed = true;
      stop();
      release();
      const canvas = host.querySelector("canvas");
      if (canvas) {
        canvas.width = canvas.height = 0;
        canvas.remove();
      }
    };
  }

  // Keep measured geometry when recycling the backing store. Each visit has
  // its own cancellation scope so a late render cannot overwrite a newer one.
  let unmount: (() => void) | undefined;
  const near = new IntersectionObserver(
    (entries) => {
      if (entries[entries.length - 1]?.isIntersecting) {
        unmount ??= mount();
      } else {
        unmount?.();
        unmount = undefined;
      }
    },
    {
      root: host.closest(".paper-note-preview,.cm-scroller,.ex-reading"),
      rootMargin: "600px",
    },
  );
  near.observe(host);
  return () => {
    near.disconnect();
    unmount?.();
  };
}
