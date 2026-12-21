export type Heading = { text: string; level: number; from: number };

const hierarchy = [
  "part",
  "chapter",
  "section",
  "subsection",
  "subsubsection",
  "paragraph",
  "subparagraph",
];

export function texHeadings(name: string, text: string): Heading[] {
  if (!name || !text) return [];
  const rows: Heading[] = [];
  // Preserve offsets into the live editor, including indentation and comments.
  const source = text.replace(
    /\\begin\{(verbatim\*?|lstlisting|minted|comment)\}[\s\S]*?\\end\{\1\}|(?<!\\)%[^\n]*/g,
    (block) => block.replace(/[^\n]/g, " "),
  );
  const re =
    /(?<!\\)\\(title|part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\]\s*)?\{/g;
  for (const m of source.matchAll(re)) {
    const start = m.index + m[0].length;
    let end = start,
      depth = 1;
    // While editing, an unfinished heading must not swallow the rest of the file.
    for (; end < Math.min(start + 4096, source.length); end++) {
      if (source[end] === "\\") end++;
      else if (source[end] === "{") depth++;
      else if (source[end] === "}" && !--depth) break;
    }
    if (depth) continue;
    const title = source
      .slice(start, end)
      .replace(/\\(?:label|thanks|footnote)\{[^{}]*\}/g, "")
      .replace(/\\[a-zA-Z]+\*?(?=\{)|[{}$]/g, "")
      .replace(/\\([&_%#])/g, "$1")
      .replace(/(?:\s|~|\\\\)+/g, " ")
      .trim();
    if (!title) continue;
    rows.push({
      text: title,
      from: m.index,
      level: hierarchy.indexOf(m[1]),
    });
  }
  const first = rows.reduce(
    (min, r) => (r.level < 0 ? min : Math.min(min, r.level)),
    hierarchy.length,
  );
  return rows.map((r) => ({ ...r, level: Math.max(0, r.level - first) }));
}
