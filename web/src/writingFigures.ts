import { base, fileData, tr } from "./writingUtils";
import type { EditorView } from "@codemirror/view";

export const figureTypes =
  "image/*,.pdf,.eps,.ps,.svg,.svgz,.tif,.tiff,.heic,.heif,.webp,.avif,.bmp,.psd,.jp2,.jxl,.dng,.exr";
export const isFigure = (n: string) =>
  /\.(png|jpe?g|pdf|eps|ps|svgz?|tiff?|gif|webp|avif|hei[cf]|bmp|ico|icns|psd|jp2|jxl|jpe|jfif|jpf|ppm|pgm|pbm|pnm|tga|hdr|exr|dds|dng|cr[23]|nef|arw|raf|orf|rw2|pef|srw|pict|cur|pcx|xbm|xpm|wdp)$/i.test(
    n,
  );

export const isTeX = (name: string) => /\.(tex|ltx|latex|rnw)$/i.test(name);
export const projectFile = "application/x-atlas-writing";
export const hasFile = (transfer: DataTransfer) =>
  transfer.types.includes("Files") || transfer.types.includes(projectFile);

async function rasterSVG(file: Blob, name: string) {
  // An image element is deliberately used instead of inserting untrusted SVG
  // markup into the page. Render at print resolution, within a fixed pixel budget.
  const raw = /\.svgz$/i.test(name)
    ? await new Response(
        file.stream().pipeThrough(new DecompressionStream("gzip")),
      ).blob()
    : file;
  const url = URL.createObjectURL(new Blob([raw], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    const scale = Math.min(
      4096 / Math.max(image.naturalWidth, image.naturalHeight),
      Math.max(1, 2400 / image.naturalWidth),
    );
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1];
  } catch {
    throw new Error(tr("Cannot render this SVG.", "无法渲染这张 SVG 图片。"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function figureItems(
  sources: (File | string)[],
  url: (name: string) => string,
) {
  let bytes = 0;
  const items = [];
  for (const file of sources) {
    const name = typeof file === "string" ? base(file) : file.name;
    const item: any =
      typeof file === "string"
        ? { source: file }
        : { name, data: await fileData(file) };
    if (/\.svgz?$/i.test(name)) {
      const blob =
        typeof file === "string" ? await (await fetch(url(file))).blob() : file;
      item.raster = await rasterSVG(blob, name);
    }
    bytes += (item.data?.length || 0) + (item.raster?.length || 0);
    if (bytes > 90 * 1024 ** 2)
      throw new Error(
        tr(
          "Drop fewer or smaller images at a time.",
          "请分批拖入图片或减小文件大小。",
        ),
      );
    items.push(item);
  }
  return items;
}

// CodeMirror uses UTF-16 offsets and normalizes line ends to LF.
export function sourceOffset(text: string, index: number) {
  if (!text.includes("\r\n")) return index;
  let pos = 0;
  while (index-- > 0 && pos < text.length)
    pos += text.startsWith("\r\n", pos) ? 2 : 1;
  return pos;
}
export function mapOffset(before: string, after: string, pos: number) {
  if (before === after) return pos;
  let a = 0,
    b = 0;
  while (a < Math.min(before.length, after.length) && before[a] === after[a])
    a++;
  while (
    b < Math.min(before.length, after.length) - a &&
    before[before.length - 1 - b] === after[after.length - 1 - b]
  )
    b++;
  if (pos <= a) return pos;
  if (pos >= before.length - b) return pos + after.length - before.length;
  return a;
}

export function dropLocation(
  e: React.DragEvent,
  name: string,
  texts: Record<string, string>,
  view: EditorView,
  visual: boolean,
) {
  const element = e.target as HTMLElement;
  const section = element.closest<HTMLElement>("[data-manuscript-file]");
  const file = section?.dataset.manuscriptFile || name;
  const text = texts[file];
  if (!isTeX(file) || text === undefined) return null;
  const bounds = e.currentTarget.getBoundingClientRect();
  if (!visual && view?.dom.isConnected) {
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const caret = view.coordsAtPos(pos);
    return {
      file,
      at: sourceOffset(text, pos),
      marker: caret && {
        left: caret.left - bounds.left,
        top: caret.top - bounds.top,
        width: 2,
        height: Math.max(14, caret.bottom - caret.top),
      },
    };
  }
  const block = element.closest<HTMLElement>(".wa-block");
  const rect = block?.getBoundingClientRect() || bounds;
  const after = e.clientY > (rect.top + rect.bottom) / 2;
  const at = block
    ? Number(after ? block.dataset.end : block.dataset.pos)
    : after
      ? text.length
      : 0;
  return {
    file,
    at,
    marker: {
      left: rect.left - bounds.left,
      top: (after ? rect.bottom : rect.top) - bounds.top,
      width: rect.width,
      height: 2,
    },
  };
}
