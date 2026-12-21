import type { PDFPageProxy, TextContent } from "pdfjs-dist/types/src/display/api";
import type { OutlineItem } from "./PdfMarkup";

export type DestinationKind = "figure" | "table" | "equation" | "citation" | "section";
export type Target = {
  kind: DestinationKind; label: string; quote: string; page: number; x: number; y: number;
  text?: string; title?: string; depth?: number; author?: string; year?: string;
  aliases?: string[]; priority?: number; source?: string;
};
export type OpticalLine = { text: string; box: [number, number, number, number] };
export type ReadingNavigation = {
  asset: string; sha: string; targets: Target[]; ocr: Record<string, OpticalLine[]>; optical_pages?: number[]; pending?: boolean;
};
export const canonicalLabel = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\d]/gu, "");

export function readingOutline(native: OutlineItem[] | null, navigation?: ReadingNavigation) {
  if (!native) return native;
  const useful = (items: OutlineItem[]): OutlineItem[] => items.flatMap(item => {
    const children = useful(item.items || []);
    return item.dest != null || children.length ? [{ ...item, items: children }] : [];
  });
  const original = useful(native);
  const sections = (navigation?.targets || []).filter(t => t.kind === "section")
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  if (!sections.length) return original;
  const known = new Map<string, OutlineItem>();
  function remember(items: OutlineItem[]) {
    for (const item of items) {
      known.set(canonicalLabel(item.title), item);
      remember(item.items || []);
    }
  }
  remember(original);
  const stack: { depth: number; item: OutlineItem }[] = [];
  for (const target of sections) {
    const title = target.title || target.quote, depth = target.depth || 1;
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    const key = canonicalLabel(title);
    let item = known.get(key);
    if (!item) {
      item = { title, page: target.page, fraction: target.y, items: [] };
      (stack.at(-1)?.item.items || original).push(item);
      known.set(key, item);
    }
    stack.push({ depth, item });
  }
  return original;
}

export function opticalText(page: PDFPageProxy, rows: OpticalLine[]): TextContent {
  const base = page.getViewport({ scale: 1 });
  const items = rows.map(({ text, box: [x, y, right, bottom] }) => {
    const h = (bottom - y) * base.height;
    const left = x * base.width, baseline = bottom * base.height - h * .2;
    const [px, py] = base.convertToPdfPoint(left, baseline);
    const [rx, ry] = base.convertToPdfPoint(left + h, baseline);
    const [ux, uy] = base.convertToPdfPoint(left, baseline - h);
    return { str: text, dir: "ltr", transform: [rx-px, ry-py, ux-px, uy-py, px, py], width: (right-x)*base.width,
      height: h, fontName: "AtlasOCR", hasEOL: true };
  });
  return { items, styles: { AtlasOCR: { ascent: .8, descent: -.2, vertical: false, fontFamily: "sans-serif" } }, lang: null };
}
