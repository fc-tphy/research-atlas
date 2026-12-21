export type SourceUnit = "page" | "chapter" | "section";
const units = {
  page: ["p.", "Page"],
  chapter: ["ch.", "Chapter"],
  section: ["sec.", "Section"],
} as const;

export function sourceLabel(unit: SourceUnit, number: string | number) {
  return "Source · " + units[unit][0] + " " + number;
}

export function sourceLocation(label: string) {
  const old = /^原文\s*·\s*第\s*(.+?)\s*([页章节])$/.exec(label);
  const current = /^Source · (p|ch|sec)\. (.+)$/.exec(label);
  if (!old && !current) return null;
  const unit: SourceUnit = old
    ? (old[2] === "页" ? "page" : old[2] === "章" ? "chapter" : "section")
    : (current![1] === "p" ? "page" : current![1] === "ch" ? "chapter" : "section");
  const number = old ? old[1] : current![2];
  return { short: units[unit][1] + " " + number, full: sourceLabel(unit, number) };
}

// Limit legacy conversions to Atlas's standalone citations, outside code fences.
export function englishCitations(body: string) {
  if (!body.includes("atlas-")) return body;
  let fence = "";
  return body.split("\n").map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) { fence = mark; return line; }
    if (fence) {
      if (mark?.[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = "";
      return line;
    }
    return line
      .replace(/^\[(原文\s*·\s*第[^\]\n]+[页章节])\](\(#atlas-source-anchor_[a-f0-9]{20}\))(\r?)$/,
        (all, label, dest, cr) => { const src = sourceLocation(label); return src ? "[" + src.full + "]" + dest + cr : all; })
      .replace(/^!\[(原文片段|原文|图|表格|公式)(\s+[\d.A-Za-z()-]+)?\](\(atlas-excerpts\/anchor_[a-f0-9]{20}\.(?:pdf|png|jpg)\))(\r?)$/,
        (_, kind: string, number, dest, cr) => "![" + ({"原文片段":"Source excerpt","原文":"Source","图":"Figure","表格":"Table","公式":"Equation"}[kind]) + (number || "") + "]" + dest + cr);
  }).join("\n");
}
