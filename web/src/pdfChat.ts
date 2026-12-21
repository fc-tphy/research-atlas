import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouse,
  type PointerEvent as ReactPointer,
} from "react";
import { t } from "./locale";
import {
  fileChatAction,
  selectedText,
  useDesk,
  type EntryAction,
} from "./workspaceUI";

// Encode only the selected pixels. Match the existing chat image size limit.
export function cropPng(
  source: HTMLCanvasElement | HTMLImageElement,
  r: number[],
) {
  const w =
      source instanceof HTMLCanvasElement ? source.width : source.naturalWidth,
    h =
      source instanceof HTMLCanvasElement
        ? source.height
        : source.naturalHeight;
  const sw = (r[2] - r[0]) * w,
    sh = (r[3] - r[1]) * h;
  if (sw <= 0 || sh <= 0) return;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let scale = Math.min(1, 900 / sw, 900 / sh);
  try {
    for (;;) {
      canvas.width = Math.ceil(sw * scale);
      canvas.height = Math.ceil(sh * scale);
      ctx.drawImage(
        source,
        r[0] * w,
        r[1] * h,
        sw,
        sh,
        0,
        0,
        canvas.width,
        canvas.height,
      );
      const data = canvas.toDataURL("image/png");
      if (data.length <= 1350000) return data;
      scale *= 0.72;
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

// Standalone files and the compiler preview have different virtual page lists.
// Use the actual painted page, including its rotation, zoom and Retina scale.
export function usePdfChat(
  path: string,
  build: string | undefined,
  report: (message: string) => void,
) {
  const desk = useDesk();
  const [armed, arm] = useState(false);
  const cleanup = useRef<() => void>(null);
  const marker = useRef<HTMLElement>(null);
  const menuOrigin = useRef<HTMLElement>(null);
  const enabled = !!path && desk.page === "writing";
  const active = enabled && armed;
  const toggle = () => arm((v) => !v);

  useLayoutEffect(() => {
    arm(false);
    return () => {
      cleanup.current?.();
      marker.current?.remove();
      const origin = menuOrigin.current;
      if (origin) desk.setMenu((old) => (old?.origin === origin ? null : old));
    };
  }, [path, build]);
  useLayoutEffect(() => {
    if (menuOrigin.current && desk.menu?.origin !== menuOrigin.current) {
      marker.current?.remove();
      marker.current = menuOrigin.current = null;
    }
  }, [desk.menu]);
  useEffect(() => {
    if (!active) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        cleanup.current?.();
        arm(false);
      }
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [active]);

  function down(e: ReactPointer<HTMLElement>) {
    if (!active || !e.isPrimary || e.button !== 0 || e.ctrlKey) return;
    const sheet = (e.target as Element).closest<HTMLElement>(
      "[data-pdf-sheet]",
    );
    const source = sheet?.querySelector<HTMLCanvasElement>("canvas");
    if (!source?.width || !source.height || !sheet || sheet.ariaBusy === "true")
      return;
    const page = sheet.dataset.page
      ? Number(sheet.dataset.page)
      : Number(
          sheet.parentElement?.closest<HTMLElement>("[data-page]")?.dataset
            .page,
        ) + 1;
    if (!(page >= 1)) return;
    e.preventDefault();
    e.stopPropagation();
    cleanup.current?.();
    window.getSelection()?.removeAllRanges();
    const id = e.pointerId;
    sheet.setPointerCapture(id);
    const box = source.getBoundingClientRect();
    const bounds = sheet.getBoundingClientRect();
    const x = (px: number) =>
      Math.max(0, Math.min(1, (px - box.left) / box.width));
    const y = (py: number) =>
      Math.max(0, Math.min(1, (py - box.top) / box.height));
    const a = x(e.clientX),
      b = y(e.clientY);
    const mark = document.createElement("i");
    mark.className = "pdf-chat-box";
    sheet.appendChild(mark);
    function draw(p: PointerEvent) {
      const u = x(p.clientX),
        v = y(p.clientY);
      const r = [
        Math.min(a, u),
        Math.min(b, v),
        Math.max(a, u),
        Math.max(b, v),
      ];
      Object.assign(mark.style, {
        left:
          ((box.left - bounds.left + r[0] * box.width) / bounds.width) * 100 +
          "%",
        top:
          ((box.top - bounds.top + r[1] * box.height) / bounds.height) * 100 +
          "%",
        width: (((r[2] - r[0]) * box.width) / bounds.width) * 100 + "%",
        height: (((r[3] - r[1]) * box.height) / bounds.height) * 100 + "%",
      });
      return r;
    }
    const move = (p: PointerEvent) => {
      if (p.pointerId === id) draw(p);
    };
    function clear(keep = false) {
      cleanup.current = null;
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", cancel);
      sheet.removeEventListener("lostpointercapture", cancel);
      if (sheet.hasPointerCapture(id)) sheet.releasePointerCapture(id);
      if (!keep) mark.remove();
    }
    function cancel() {
      clear();
    }
    function finish(p: PointerEvent) {
      if (p.pointerId !== id) return;
      const rect = draw(p);
      if (
        (rect[2] - rect[0]) * box.width < 4 ||
        (rect[3] - rect[1]) * box.height < 4 ||
        !sheet.isConnected ||
        source !== sheet.querySelector("canvas")
      )
        return clear();
      clear(true);
      arm(false);
      marker.current = mark;
      menuOrigin.current = sheet;
      const png = () => {
        const data = source.isConnected && cropPng(source, rect);
        if (!data) throw Error(t("请重新框选区域"));
        return data;
      };
      const notify = (err: Error) =>
        report(err.message);
      desk.setMenu({
        origin: sheet,
        x: p.clientX,
        y: p.clientY,
        actions: [
          {
            label: t("发送到 AI 对话"),
            run: () => {
              try {
                desk.sendToChat({
                  text: path + " · Page " + page,
                  consent: true,
                  image: png(),
                  projectPdf: { path, page, rect, build },
                });
              } catch (err) {
                notify(err);
              }
            },
          },
          {
            label: t("复制图像"),
            run: async () => {
              try {
                const raw = Uint8Array.from(atob(png().split(",")[1]), (c) =>
                  c.charCodeAt(0),
                );
                await navigator.clipboard.write([
                  new ClipboardItem({
                    "image/png": new Blob([raw], { type: "image/png" }),
                  }),
                ]);
              } catch (err) {
                notify(err);
              }
            },
          },
          { label: t("取消"), run: () => {} },
        ],
      });
    }
    cleanup.current = cancel;
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", cancel);
    sheet.addEventListener("lostpointercapture", cancel);
  }

  function menu(
    e: ReactMouse<HTMLElement>,
    extra: EntryAction[] = [],
    search?: (q: string) => void,
  ) {
    if (
      !enabled ||
      e.defaultPrevented ||
      (e.target as Element).closest("a,button,input,[role=menu]")
    )
      return;
    const origin = e.currentTarget;
    const quote = selectedText(origin);
    const send = fileChatAction(desk, origin, quote);
    if (!send) return;
    e.preventDefault();
    e.stopPropagation();
    menuOrigin.current = origin;
    desk.setMenu({
      origin,
      x: e.clientX,
      y: e.clientY,
      actions: [
        ...(quote
          ? [
              {
                label: t("复制"),
                run: () => void navigator.clipboard.writeText(quote),
              },
            ]
          : []),
        send,
        ...(quote && search
          ? [{ label: t("在 PDF 中查找"), run: () => search(quote) }]
          : []),
        { label: t("框选区域"), run: () => arm(true), divider: true },
        ...extra,
      ],
    });
  }
  return { enabled, active, toggle, down, menu };
}
