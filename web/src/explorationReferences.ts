import { markdownLanguage } from "@codemirror/lang-markdown";
import type { syntaxTree } from "@codemirror/language";
import type { Row } from "./shared";

export type Citation = { id: string; label: string; hash: string; from: number; occurrence: number; focus: Row };

// The same parser drives decorations, source counts, and PDF-to-note navigation.
// Never rewrite a saved label when a second source is added.
export function citationsIn(text: string, parsed?: ReturnType<typeof syntaxTree>) {
  const indexes = new Map<string, number>();
  const result: Citation[] = [];
  const pattern = /\[([^\]\n]+)\]\((#source\/(source_[a-f0-9]+)(?:\/([^\s)]+))?)\)/g;
  if (!text.includes("#source/")) return result;
  if (!parsed && /[\x60~]|^(?: {4}|\t| {0,3}<)/m.test(text)) parsed = markdownLanguage.parser.parse(text);
  for (const match of text.matchAll(pattern)) {
    if (parsed && inCode(parsed, match.index)) continue;
    const [, label, hash, id, location] = match;
    let focus: Row;
    try {
      focus = location ? JSON.parse(decodeURIComponent(location)) : {};
      if (!focus || typeof focus !== "object" || Array.isArray(focus)) continue;
    } catch { continue; }
    const occurrence = indexes.get(hash) || 0;
    indexes.set(hash, occurrence + 1);
    result.push({ id, label, hash, from: match.index, occurrence, focus });
  }
  return result;
}

export function sourceNames(ids: string[], sources: Map<string, Row>) {
  const names: Record<string, string> = {};
  if (ids.length < 2) return names;
  const seen = new Set<string>();
  for (const id of ids) {
    const src = sources.get(id);
    if (!src) continue;
    const first = Array.isArray(src.authors) ? src.authors[0] : src.authors;
    const author = String(first?.name || (typeof first === "string" ? first : "")).split(",")[0].trim();
    const title = String(src.title || src.filename || src.file || "").replace(/\.[^.]{2,5}$/, "");
    const name = author ? [author, src.year].filter(Boolean).join(" ") :
      title.length > 24 ? title.slice(0, 23) + "…" : title;
    let short = name;
    for (let n = 2; seen.has(short); n++) short = name + " · " + n;
    names[id] = short;
    seen.add(short);
  }
  return names;
}

export function inCode(tree: ReturnType<typeof syntaxTree>, pos: number) {
  let node = tree.resolveInner(pos, 1);
  while (node.parent) {
    if (/^(InlineCode|FencedCode|CodeBlock|HTMLBlock)$/.test(node.name))
      return true;
    node = node.parent;
  }
  return false;
}
