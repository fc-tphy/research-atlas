import type { PDFDocumentProxy } from "pdfjs-dist";
import { occurrences } from "./writingUtils";
import { flowFor } from "./pdfReferenceText";
import { pdfTextPoint } from "./pdfTextSelection";

// SyncTeX can associate an entire paragraph with a single input line.
// Use the local word and its neighbors to refine the match within that
// page/file. Text hints never leave the browser.
// Padding inside a word stands for non-printing TeX formatting. Preserve
// its source offsets while comparing just the visible characters.
const tokens = /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}](?:\u200b+(?=[\p{L}\p{N}\p{M}]))?)+/gu;
const fold = (word?: string) => word?.replaceAll("\u200b", "").normalize("NFKC").toLowerCase();
export type TextHint = {
  word: string;
  character?: number;
  before?: string;
  after?: string;
  context?: string[];
};
// A wrapped sentence (or even two columns) can repeat the very same
// phrase. Prefer the immediate neighbors, using more of the sentence
// to break ties before falling back to the approximate SyncTeX line.
const neighbors = Array.from({ length: 15 }, (_, i) => [-i - 2, i + 2]).flat();

export function textHint(text: string, offset: number): TextHint | undefined {
  const start = Math.max(0, offset - 192);
  const words = [...text.slice(start, offset + 192).matchAll(tokens)];
  let i = words.findIndex(
    (m) => start + m.index <= offset && offset < start + m.index + m[0].length,
  );
  if (i < 0) i = words.findIndex(m => start + m.index + m[0].length === offset);
  if (i < 0) return;
  const word = fold(words[i][0]);
  if (!word || word.length > 64) return;
  const prefix = words[i][0].slice(0, offset - start - words[i].index);
  return {
    word,
    character: Math.min(fold(prefix).length, word.length - 1),
    before: fold(words[i - 1]?.[0]),
    after: fold(words[i + 1]?.[0]),
    context: neighbors.map(d => fold(words[i + d]?.[0])),
  };
}

function matchWord<T>(hint: TextHint, sections: Iterable<[T, string]>,
  distance?: (section: T, at: number, length: number) => number) {
  let best = -1,
    nearest = Infinity,
    found: { section: T; offset: number; token: string } | undefined;
  for (const [section, text] of sections) {
    if (!fold(text).includes(hint.word)) continue;
    const words = [...text.matchAll(tokens)];
    for (const [i, m] of words.entries()) {
      if (fold(m[0]) !== hint.word) continue;
      // Repeated phrases can be on the same wrapped source line. Resolve
      // them by nearby printed words before using SyncTeX's line distance.
      let score = 8 * (
        Number(!!hint.before && hint.before === fold(words[i - 1]?.[0])) +
        Number(!!hint.after && hint.after === fold(words[i + 1]?.[0]))
      );
      if (!score && hint.word.length === 1) continue;
      hint.context?.forEach((word, j) => {
        if (word && word === fold(words[i + neighbors[j]]?.[0]))
          score += j < 2 ? 2 : j < 4 ? 1 : j < 12 ? 0.5 : 0.25;
      });
      if (score < best) continue;
      const d = distance?.(section, m.index, m[0].length) ?? 0;
      if (score === best && d > nearest) continue;
      found =
        score === best && d === nearest
          ? undefined
          : { section, offset: m.index, token: m[0] };
      best = score;
      nearest = d;
    }
  }
  return found;
}

type PdfPosition = { page: number; x: number; y: number; box?: number[] };

// At a page break SyncTeX can return only the preceding page's column
// box. Check the neighboring text layers only if the word is absent.
export async function syncPage(
  doc: PDFDocumentProxy,
  focus: PdfPosition & { alternatives?: PdfPosition[]; hint: TextHint },
) {
  const seen = new Set<number>();
  const read = (positions: PdfPosition[]) => Promise.all(
    positions.filter(p => {
      if (p.page < 1 || p.page > doc.numPages || seen.has(p.page)) return false;
      seen.add(p.page);
      return true;
    }).map(async (p): Promise<[PdfPosition, string]> => {
      const page = await doc.getPage(p.page);
      const text = await page.getTextContent();
      const runs = text.items.map(i => "str" in i ? i.str + (i.hasEOL ? "\n" : " ") : "");
      return [p, runs.join("").replace(/(\p{L})[-\u00ad\u2010]\n(?=\p{Ll})/gu, "$1")];
    }),
  );
  const runs = await read([focus, ...(focus.alternatives || [])]);
  const match = matchWord(focus.hint, runs);
  if (match) return match.section;
  if (focus.hint.word.length < 3 || runs.some(([, text]) =>
    [...text.matchAll(tokens)].some(m => fold(m[0]) === focus.hint.word))) return focus;
  const adjacent = await read([focus.page - 1, focus.page + 1].map(page =>
    ({ page, x: focus.x, y: focus.y })));
  return matchWord(focus.hint, adjacent)?.section ?? focus;
}

// Keep UTF-16 offsets intact for CodeMirror. A control word, label or
// comment is not a printed neighbor of the selected word.
const blank = (s: string) => s.replace(/[^\n]/g, " ");
const comments = (s: string) => s.replace(/\\[\\%]|%[^\n]*/g, blank);
const printed = (s: string) => s
  .replace(/\\(?:textbf|textit|textnormal|textrm|textsf|textsl|textsc|emph|underline)\{([^{}\n]+)\}/g,
    (full, body) => "\u200b".repeat(full.length - body.length - 1) + body + "\u200b")
  .replace(/\\(?:begin|end|label|ref|cite|input|include|color|textcolor)\s*(?:\[[^\]]*\]\s*)?\{[^{}]*\}|\\[a-zA-Z@]+|#[1-9]/g, blank);
type Sources = Record<string, string>;
type Definition = { file: string; command: string; start: number; body: number; end: number };

function* definitions(file: string, source: string): Generator<Definition> {
  const pattern = /\\(?:(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*\{?\s*\\([A-Za-z@]+)\s*\}?\s*(?:\[[^\]]*\]\s*){0,2}|(?:def|gdef|edef)\s*\\([A-Za-z@]+)(?:#[1-9])*\s*|(?:title|author|date|thanks)\s*(?:\[[^\]]*\]\s*)?)\{/g;
  let m: RegExpExecArray;
  while ((m = pattern.exec(source))) {
    const body = pattern.lastIndex;
    let depth = 1, end = body;
    for (; end < source.length && depth; end++) {
      if (source[end] === "\\") end++;
      else if (source[end] === "{") depth++;
      else if (source[end] === "}") depth--;
    }
    if (depth) break;
    yield { file, command: m[1] || m[2] || "maketitle", start: m.index, body, end };
    pattern.lastIndex = end;
  }
}

function position(name: string, source: string, at: number) {
  const prev = source.slice(0, at);
  return { name, line: prev.split("\n").length, column: at - prev.lastIndexOf("\n") - 1 };
}

function sourceNames(texts: Sources, name: string, entry?: string) {
  return [...new Set([name, entry, ...Object.keys(texts)])].filter(
    n => n && typeof texts[n] === "string" && /\.(?:tex|ltx|latex|rnw)$/i.test(n));
}

// SyncTeX records the expansion site, often pages away from the definition.
// Follow literal uses only. Never interpret or evaluate user TeX.
export function sourceAnchor(texts: Sources, name: string, at: number, entry?: string) {
  const src = comments(texts[name]);
  const hint = textHint(printed(src), at);
  const original = position(name, src, at);
  for (const def of definitions(name, src)) {
    if (at < def.body || at >= def.end) continue;
    for (const file of sourceNames(texts, entry || name, name)) {
      const s = file === name ? src : comments(texts[file]);
      const defs = [...definitions(file, s)];
      for (const use of s.matchAll(/\\([A-Za-z@]+)/g)) {
        if (use[1] !== def.command || defs.some(d => d.start <= use.index && use.index < d.end)) continue;
        return { anchor: position(file, s, use.index), hint, fallback: original };
      }
    }
  }
  return { anchor: original, hint };
}

export function sourcePosition(texts: Sources, name: string, line: number, hint?: TextHint, entry?: string) {
  const src = comments(texts[name]);
  const lines = src.split("\n");
  const center = Math.min(lines.length, Math.max(1, line));
  if (!hint) return { name, line: center };
  // TeX can assign every line of a paragraph (including a long \textcolor
  // argument) to the closing brace. Keep the small window across paragraphs
  // but include the rest of the current one in either direction.
  let first = center - 1, last = center;
  while (first > 0 && lines[first - 1].trim()) first--;
  while (last < lines.length && lines[last].trim()) last++;
  const start = Math.max(0, Math.min(first, center - 9));
  const base = lines.slice(0, start).reduce((n, s) => n + s.length + 1, 0);
  const local = lines.slice(start, Math.max(last, center + 8)).join("\n");
  const centerOffset = lines.slice(start, center - 1).reduce((n, s) => n + s.length + 1, 0);
  const distance = (at: number) => Math.max(0, centerOffset - at, at - centerOffset - lines[center - 1].length);
  const sections: [{file: string; base: number; use?: number}, string][] =
    [[{file:name, base}, printed(local)]];
  const uses = new Map<string, number>();
  for (const m of local.matchAll(/\\([A-Za-z@]+)/g))
    uses.set(m[1], Math.min(uses.get(m[1]) ?? Infinity, distance(m.index)));
  if (uses.size) for (const file of sourceNames(texts, name, entry)) {
    const s = file === name ? src : comments(texts[file]);
    for (const def of definitions(file, s)) {
      if (!uses.has(def.command)) continue;
      if (file === name && def.body >= base && def.end <= base + local.length) continue;
      sections.push([{file, base:def.body, use:uses.get(def.command)}, printed(s.slice(def.body, def.end - 1))]);
    }
  }
  const match = matchWord(hint, sections, (section, at) => section.use ?? distance(at));
  if (!match) return { name, line: center };
  const { file, base: offset } = match.section;
  const at = offset + match.offset;
  const { token } = match;
  if (!token.includes("\u200b"))
    return { ...position(file, texts[file], at), length: token.length };
  let char = hint.character ?? 0;
  for (const part of token.matchAll(/[^\u200b]+/gu)) {
    const size = fold(part[0]).length;
    if (char < size)
      return { ...position(file, texts[file], at + part.index), length: part[0].length };
    char -= size;
  }
  return { name: file, line: position(file, texts[file], at).line };
}

function* runs(layer: HTMLElement): Generator<[Text, string]> {
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    yield [node, node.data];
  }
}

// Use the same measured gaps as selection, including adjacent font runs
// that contribute to a single word. Keep DOM offsets for the reverse trip.
function pageText(flow: ReturnType<typeof flowFor>) {
  const spans: {node: Text; start: number; length: number}[] = [];
  let text = "";
  for (const [index, run] of flow.runs.entries()) {
    const node = run.node, s = node.data;
    // PDF.js splits hyphenated words across text nodes. Only drop a
    // line-ending hyphen, and keep a mapping back to each original node.
    const prev = spans.at(-1);
    if (prev && /[\p{L}][-\u00ad\u2010]$/u.test(prev.node.data) &&
        /^\p{Ll}/u.test(s) && prev.node.parentElement?.nextElementSibling?.tagName === "BR") {
      text = text.slice(0, -1);
      prev.length--;
    } else if (prev && run.start > flow.runs[index - 1].end) text += " ";
    spans.push({ node, start: text.length, length: s.length });
    text += s;
  }
  return { spans, text };
}

export function pdfHint(layer: HTMLElement, x: number, y: number) {
  if (!layer) return;
  const flow = flowFor(layer, layer.getBoundingClientRect());
  const point = pdfTextPoint(layer, flow, {clientX:x, clientY:y}, "glyph");
  if (!point) return;
  const { spans, text } = pageText(flow);
  const span = spans.find(s => s.node === point.node);
  return span && textHint(text, span.start + Math.min(span.length, point.offset));
}

export function pdfWordBounds(layer: HTMLElement, view, hint: TextHint, point: number[]) {
  const page = layer.getBoundingClientRect();
  const { spans, text } = pageText(flowFor(layer, page));
  const bounds = (offset: number, length: number) => {
    const at = offset + Math.min(hint.character ?? 0, length - 1);
    const span = spans.find(s => s.start <= at && at < s.start + s.length);
    // A Range spanning multiple lines would shade the entire column.
    if (!span) return;
    const from = Math.max(offset, span.start);
    return rangeBounds(page, view, span.node, from - span.start,
      Math.min(offset + length, span.start + span.length) - from);
  };
  const hit = matchWord(hint, [[0, text]], (_, at, len) => {
    const box = bounds(at, len);
    return box ? Math.hypot(box.left - point[0], 3 * (box.top + box.height - point[1])) : Infinity;
  });
  if (!hit) return;
  return bounds(hit.offset, hit.token.length);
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
