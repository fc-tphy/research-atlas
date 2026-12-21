import type { PDFDocumentProxy } from "pdfjs-dist";
import { occurrences } from "./writingUtils";

// SyncTeX can associate an entire paragraph with a single input line.
// Use the local word and its neighbors to refine the match within that
// page/file. Text hints never leave the browser.
const tokens = /[\p{L}\p{N}\p{M}]+/gu;
export type TextHint = { word: string; before?: string; after?: string };

export function textHint(text: string, offset: number): TextHint | undefined {
  const start = Math.max(0, offset - 96);
  const words = [...text.slice(start, offset + 96).matchAll(tokens)];
  const i = words.findIndex(
    (m) => start + m.index <= offset && offset <= start + m.index + m[0].length,
  );
  if (i < 0 || words[i][0].length < 2 || words[i][0].length > 64) return;
  return {
    word: words[i][0].toLowerCase(),
    before: words[i - 1]?.[0].toLowerCase(),
    after: words[i + 1]?.[0].toLowerCase(),
  };
}

function matchWord<T>(hint: TextHint, sections: Iterable<[T, string]>) {
  let best = -1,
    found: { section: T; offset: number; length: number } | undefined;
  for (const [section, text] of sections) {
    if (!text.toLowerCase().includes(hint.word)) continue;
    const words = [...text.matchAll(tokens)];
    for (const [i, m] of words.entries()) {
      if (m[0].toLowerCase() !== hint.word) continue;
      const score =
        Number(
          !!hint.before && hint.before === words[i - 1]?.[0].toLowerCase(),
        ) +
        Number(!!hint.after && hint.after === words[i + 1]?.[0].toLowerCase());
      if (score < best) continue;
      found =
        score === best
          ? undefined
          : { section, offset: m.index, length: m[0].length };
      best = score;
    }
  }
  return found;
}

type PdfPosition = { page: number; x: number; y: number; box?: number[] };

// At a page break SyncTeX may list the footer first. Compare text only
// where the map points, without rendering canvases or sending words out.
export async function syncPage(
  doc: PDFDocumentProxy,
  focus: PdfPosition & { alternatives: PdfPosition[]; hint: TextHint },
) {
  const candidates = [focus, ...focus.alternatives].filter(
    (p) => p.page >= 1 && p.page <= doc.numPages,
  );
  const runs = await Promise.all(
    candidates.map(async (p): Promise<[PdfPosition, string]> => {
      const page = await doc.getPage(p.page);
      const text = await page.getTextContent();
      return [p, text.items.map((i) => ("str" in i ? i.str : "")).join(" ")];
    }),
  );
  return matchWord(focus.hint, runs)?.section ?? focus;
}

export function sourcePosition(text: string, line: number, hint?: TextHint) {
  const lines = text.split("\n");
  const center = Math.min(lines.length, Math.max(1, line));
  if (!hint) return { line: center };
  // A title or a paragraph can map to the line where TeX emitted it.
  const start = Math.max(0, center - 9);
  const match = matchWord(hint, lines.slice(start, center + 8).entries());
  return match
    ? {
        line: start + match.section + 1,
        column: match.offset,
        length: match.length,
      }
    : { line: center };
}

function* runs(layer: HTMLElement): Generator<[Text, string]> {
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    yield [node, node.data];
  }
}

export function pdfWordBounds(layer: HTMLElement, view, hint: TextHint) {
  const hit = matchWord(hint, runs(layer));
  if (!hit) return;
  return rangeBounds(
    layer.getBoundingClientRect(),
    view,
    hit.section,
    hit.offset,
    hit.length,
  );
}

export function pdfSearchBounds(layer: HTMLElement, view, query: string) {
  const page = layer.getBoundingClientRect();
  const boxes = [];
  for (const [node, text] of runs(layer)) {
    for (const at of occurrences(text, query, false))
      boxes.push(rangeBounds(page, view, node, at, query.length));
  }
  return boxes;
}

function rangeBounds(
  page: DOMRect,
  view,
  node: Text,
  from: number,
  length: number,
) {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, from + length);
  const rect = range.getBoundingClientRect();
  if (!page.width || !page.height || !rect.width || !rect.height) return;
  const sx = view.width / page.width,
    sy = view.height / page.height;
  return {
    left: (rect.left - page.left) * sx,
    top: (rect.top - page.top) * sy,
    width: rect.width * sx,
    height: rect.height * sy,
    transform: "none",
  };
}
