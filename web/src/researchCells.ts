import { sourceLanguage } from "./researchLanguages";
import { jsonLanguage } from "@codemirror/lang-json";

export type SourceCell = {
  from: number;
  to: number;
  language: string;
  kind: string;
  value: string;
  encode?: (value: string) => string;
  lineBounded?: boolean;
  id?: string;
  label?: string;
  nativeType?: string;
  groups?: { id: number; start: number; end: number; closed: boolean }[];
  parent?: number;
};

export const wolframPackage = (ext: string) => ext === ".wl" || ext === ".wls";

// Only top-level comments on their own line can introduce a Package Editor cell.
// Keep the original offsets so editing a cell preserves whitespace and native markers.
function packageCells(text: string): SourceCell[] {
  const cells: SourceCell[] = [];
  const groupStack: NonNullable<SourceCell["groups"]> = [];
  const levels = ["Title", "Chapter", "Section", "Subsection", "Subsubsection"];
  let start = 0, style = "", closed = false, depth = 0, comments = 0, quoted = false;
  let lineStart = 0, lastCode = "", nextToken = -1;
  function emit(end: number) {
    const raw = text.slice(start, end);
    if (!raw.trim() && !style) return;
    let from = start, to = end;
    // The separator newline belongs to the package, not the editable input.
    if (end < text.length) {
      if (to > from && text[to - 1] === "\n") to--;
      if (to > from && text[to - 1] === "\r") to--;
    }
    const prose = !!style && !["Code", "Input", "InitializationCell", "Program"].includes(style);
    let value = text.slice(from, to);
    const wrapped = prose && /^(\s*\(\*)([\s\S]*)(\*\)\s*)$/.exec(value);
    if (wrapped) {
      from += wrapped[1].length;
      to = from + wrapped[2].length;
      value = wrapped[2];
    }
    const level = levels.indexOf(style);
    if (level >= 0) {
      while (groupStack.length && levels.indexOf(cells[groupStack.at(-1).start]?.nativeType) >= level) groupStack.pop();
      groupStack.push({ id: cells.length, start: cells.length, end: cells.length, closed });
    }
    for (const group of groupStack) group.end = cells.length;
    cells.push({ from, to, value, language: "wolfram", kind: prose ? style : "代码",
      nativeType: style || "Input", groups: [...groupStack] });
  }
  for (const line of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (!line[0].length) break;
    const body = line[0].trim(), end = lineStart + line[0].length;
    if (!depth && !quoted && !comments) {
      const marker = /^\(\*\s*::(Package|Title|Chapter|Section|Subsection|Subsubsection|Text|Code|Input|Program|InitializationCell)::(?:(Closed|Open)::)?\s*\*\)$/.exec(body);
      if (marker || (!lineStart && body.startsWith("#!"))) {
        emit(lineStart);
        style = marker && marker[1] !== "Package" ? marker[1] : "";
        closed = marker?.[2] === "Closed";
        start = lineStart = end;
        lastCode = "";
        continue;
      }
      if (!style && !body && !/[=:+\-*\/^@&,|~\\]$/.test(lastCode)) {
        if (nextToken < end) {
          nextToken = end;
          while (nextToken < text.length && /\s/.test(text[nextToken])) nextToken++;
        }
        const following = text[nextToken] || "";
        if (following && !"/@+*^~&|".includes(following)) {
          emit(lineStart);
          start = lineStart = end;
          continue;
        }
      }
    }
    for (let i = lineStart; i < end; i++) {
      const c = text[i], pair = text.slice(i, i + 2);
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (pair === "(*") { comments++; i++; }
      else if (comments) { if (pair === "*)") { comments--; i++; } }
      else if (c === '"') quoted = true;
      else if ("([{".includes(c) || pair === "<|") { depth++; if (pair === "<|") i++; }
      else if (")]}".includes(c) || pair === "|>") { depth = Math.max(0, depth - 1); if (pair === "|>") i++; }
    }
    if (style && !["Code", "Input", "Program", "InitializationCell"].includes(style) &&
        !comments && !quoted && !depth && body.endsWith("*)") && text.slice(start, end).trimStart().startsWith("(*")) {
      // Exported packages often omit ::Input:: after a section title.
      emit(end);
      start = end;
      style = "";
      closed = false;
    }
    if (body) lastCode = body;
    lineStart = end;
  }
  emit(text.length);
  if (!cells.length) cells.push({ from: text.length, to: text.length, value: "", kind: "代码", language: "wolfram", nativeType: "Input" });
  return cells;
}

function wolframCells(text: string): SourceCell[] {
  const out: SourceCell[] = [];
  const stack: {
    cell: boolean;
    start: number;
    comma: number;
    style: string;
    group?: { id: number; start: number; end: number; closed: boolean };
  }[] = [];
  let comments = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i],
      pair = text.slice(i, i + 2);
    if (pair === "(*") {
      comments++;
      i++;
      continue;
    }
    if (comments) {
      if (pair === "*)") {
        comments--;
        i++;
      }
      continue;
    }
    let frame = stack.at(-1);
    if (ch === '"') {
      const begin = i;
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === '"') break;
      }
      if (frame?.cell && frame.comma >= 0 && !frame.style)
        frame.style = text.slice(begin + 1, i);
    } else if (ch === "[" || ch === "{" || ch === "(") {
      const cell =
        ch === "[" &&
        /(?:^|[^\w$])Cell\s*$/.test(text.slice(Math.max(0, i - 20), i));
      const group =
        ch === "[" &&
        /(?:^|[^\w$])CellGroupData\s*$/.test(text.slice(Math.max(0, i - 25), i))
          ? { id: i, start: out.length, end: out.length, closed: false }
          : undefined;
      stack.push({ cell, start: i + 1, comma: -1, style: "", group });
    } else if (ch === ",") {
      if ((frame?.cell || frame?.group) && frame.comma < 0) frame.comma = i;
    } else if (ch === "]" || ch === "}" || ch === ")") {
      frame = stack.pop();
      if (frame?.group) {
        frame.group.end = out.length - 1;
        if (frame.comma >= 0)
          frame.group.closed = /^\s*Closed\b/.test(
            text.slice(frame.comma + 1, i),
          );
      }
      if (!frame?.cell || frame.comma < 0 || !frame.style) continue;
      const raw = text.slice(frame.start, frame.comma);
      if (/^\s*CellGroupData\s*\[/.test(raw)) continue;
      const boxed = /^\s*BoxData\[\s*("(?:\\.|[^"\\])*")\s*\]\s*$/s.exec(raw);
      const quoted = boxed?.[1] || raw.trim();
      let value = raw,
        encode: SourceCell["encode"];
      if (quoted.startsWith('"')) {
        try {
          const str = JSON.parse(quoted);
          if (typeof str === "string") {
            value = str;
            encode = (v) => raw.replace(quoted, () => JSON.stringify(v));
          }
        } catch {
          /* Wolfram-specific escape sequences remain editable as source. */
        }
      }
      const kind = /^(Input|Code|Program|InitializationCell)$/.test(frame.style)
        ? "代码"
        : /^(Output|Print|Message|Graphics)$/.test(frame.style)
          ? "输出"
          : frame.style;
      out.push({
        from: frame.start,
        to: frame.comma,
        language: "wolfram",
        kind,
        nativeType: frame.style,
        label: /\bCellLabel\s*->\s*"([^"]+)"/.exec(
          text.slice(frame.comma, i),
        )?.[1],
        groups: stack.flatMap((n) => (n.group ? [n.group] : [])),
        value,
        encode,
      });
    }
  }
  return out;
}

function cadabraCells(text: string): SourceCell[] {
  const out: SourceCell[] = [];
  const obj = jsonLanguage.parser.parse(text).topNode.getChild("Object");
  if (!obj) return out;
  function property(node: typeof obj, name: string) {
    for (const p of node.getChildren("Property")) {
      const key = p.getChild("PropertyName");
      if (key && text.slice(key.from, key.to) === JSON.stringify(name))
        return p.lastChild;
    }
  }
  function visit(node: typeof obj, parent?: number) {
    const type = property(node, "cell_type"),
      source = property(node, "source");
    const kind = type && text.slice(type.from + 1, type.to - 1);
    let value;
    if (source) {
      try {
        value = JSON.parse(text.slice(source.from, source.to));
      } catch {}
    }
    let current = parent;
    if (typeof value === "string" && kind) {
      const output = !["input", "latex", "text", "markdown"].includes(kind);
      current = out.length;
      out.push({
        from: source.from,
        to: source.to,
        language:
          kind === "input"
            ? "cadabra"
            : kind.includes("latex")
              ? "latex"
              : "text",
        kind: output
          ? "输出"
          : kind === "input"
            ? "代码"
            : kind === "latex"
              ? "LaTeX"
              : "文本",
        value,
        encode: JSON.stringify,
        nativeType: kind,
        parent,
      });
    }
    const nested = property(node, "cells");
    for (const inner of nested?.getChildren("Object") || []) {
      const src = property(inner, "source");
      if (
        kind === "latex" &&
        src &&
        text.slice(src.from, src.to) === text.slice(source?.from, source?.to)
      )
        continue;
      visit(inner, current);
    }
  }
  for (const n of property(obj, "cells")?.getChildren("Object") || []) visit(n);
  return out;
}

export function appendScientificCell(
  text: string,
  ext: string,
  prose: boolean,
  section = false,
) {
  if (ext === ".jl" && /^# ╔═╡/m.test(text)) {
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const id = crypto.randomUUID();
    const marker = /^# ╔═╡ Cell order:[^\n]*(?:\n|$)/m.exec(text);
    const cut = marker?.index ?? text.length;
    const prefix = text.slice(0, cut);
    const body = "# ╔═╡ " + id + nl + (prose ? 'md""""""' : "begin" + nl + nl + "end") + nl + nl;
    const order = text.slice(cut);
    // Pluto reserves two trailing IDs for its embedded environment.
    const last = /^# [╟╠][─═]00000000-0000-0000-0000-00000000000[12]/m.exec(order);
    const at = last?.index ?? order.length;
    const label = "# " + (prose ? "╟─" : "╠═") + id + nl;
    return prefix + (prefix.endsWith("\n") ? "" : nl) + body +
      (marker ? order.slice(0, at).replace(/([^\n])$/, "$1" + nl) + label + order.slice(at) : "");
  }
  if (wolframPackage(ext)) {
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const sep = text.length && !text.endsWith("\n") ? nl + nl : nl;
    return text + sep + "(* ::" + (section ? "Section" : prose ? "Text" : "Input") + ":: *)" + nl +
      (prose ? "(**)" + nl : "");
  }
  if (ext === ".cnb") {
    let book;
    try {
      book = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(book?.cells)) return;
    book.cells.push({
      cell_origin: "client",
      cell_type: prose ? "latex" : "input",
      source: "",
    });
    return JSON.stringify(book, null, 2) + "\n";
  }
  const root = /\bNotebook\s*\[\s*\{/.exec(text);
  if (!root) return;
  const begin = root.index + root[0].length;
  let depth = 1,
    comment = 0,
    quote = false;
  for (let i = begin; i < text.length; i++) {
    const ch = text[i],
      pair = text.slice(i, i + 2);
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === '"') quote = false;
      continue;
    }
    if (pair === "(*") {
      comment++;
      i++;
      continue;
    }
    if (comment) {
      if (pair === "*)") {
        comment--;
        i++;
      }
      continue;
    }
    if (ch === '"') quote = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      const sep = text
        .slice(begin, i)
        .replace(/\(\*[\s\S]*?\*\)/g, "")
        .trim()
        ? ",\n"
        : "";
      return (
        text.slice(0, i) +
        sep +
        (prose ? 'Cell["", "Text"]' : 'Cell[BoxData[""], "Input"]') +
        text.slice(i)
      );
    }
  }
}

export function sourceCells(text: string, ext: string): SourceCell[] {
  if (wolframPackage(ext)) return packageCells(text);
  if (ext === ".nb") return wolframCells(text);
  if (ext === ".cnb") return cadabraCells(text);
  const cells: SourceCell[] = [];
  function add(
    from: number,
    to: number,
    language: string,
    kind: string,
    id?: string,
  ) {
    if (to < from) return;
    cells.push({
      from,
      to,
      language,
      kind,
      value: text.slice(from, to),
      lineBounded: true,
      id,
    });
  }
  if ([".md", ".qmd", ".rmd"].includes(ext)) {
    const fences = /^([\x60~]{3,})[ \t]*(\{?[\w.+-]+[^\r\n]*)?[ \t]*\r?$/gm;
    let start = 0,
      m: RegExpExecArray;
    while ((m = fences.exec(text))) {
      const label = m[2]?.trim();
      const close = new RegExp(
        "^" + m[1][0] + "{" + m[1].length + ",}[ \\t]*\\r?$",
        "gm",
      );
      close.lastIndex = fences.lastIndex + 1;
      const end = close.exec(text);
      if (!end) break;
      const lang = label?.replace(/^\{/, "").split(/[\s,}]/)[0];
      const family = lang && sourceLanguage(lang);
      if (label && (ext !== ".md" || label.includes("{#") || family)) {
        if (m.index > start) add(start, m.index, "markdown", "Markdown");
        add(
          fences.lastIndex + 1,
          end.index,
          family || lang,
          "代码",
          /\{#([^\s}]+)/.exec(label)?.[1],
        );
        start =
          end.index +
          end[0].length +
          (text[end.index + end[0].length] === "\n" ? 1 : 0);
      }
      fences.lastIndex = end.index + end[0].length;
    }
    if (
      (cells.length && start < text.length) ||
      (!cells.length && ext !== ".md")
    )
      add(start, text.length, "markdown", "Markdown");
    return cells;
  }
  if (ext === ".mac") {
    // Maxima ends a complete input with ; or $. Ignore both inside strings, comments and lists.
    let start = 0, depth = 0, quoted = false, comment = 0;
    const statement = (end: number) => {
      const raw = text.slice(start, end), offset = raw.search(/\S/);
      if (offset >= 0) add(start + offset, end, "maxima", "代码");
      start = end;
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i], pair = text.slice(i, i + 2);
      if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; }
      else if (pair === "/*") { comment++; i++; }
      else if (comment) { if (pair === "*/") { comment--; i++; } }
      else if (ch === '"') quoted = true;
      else if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      else if (!depth && (ch === ";" || ch === "$")) statement(i + 1);
    }
    statement(text.length);
    for (const cell of cells) cell.lineBounded = false;
    return cells;
  }
  if (!/^(?:\.pyw?|\.r|\.jl|\.[cm]?js|\.ts|\.sage|\.cdb|\.m|\.sh)$/.test(ext)) return [];
  const markers = [
    ...text.matchAll(
      /^[ \t]*(?:#|\/\/|%)[ \t]*(?:%%(?:[^\r\n]*)|╔═╡[^\r\n]*)\r?$/gm,
    ),
  ];
  if (!markers.length) return [];
  const pluto = ext === ".jl" && markers.some((m) => m[0].includes("╔═╡"));
  const order = pluto
    ? [...text.matchAll(/^# [╠╟][═─]([\da-f-]{36})\s*$/gim)].map((m) => m[1])
    : [];
  if (!pluto && markers[0].index > 0) add(0, markers[0].index, ext, "代码");
  markers.forEach((m, i) => {
    if (m[0].includes("╔═╡ Cell order:")) return;
    const from =
      m.index + m[0].length + (text[m.index + m[0].length] === "\n" ? 1 : 0);
    const id = pluto ? /╔═╡\s+([\da-f-]{36})/i.exec(m[0])?.[1] : undefined;
    if (id && /^00000000-0000-0000-0000-00000000000[12]$/.test(id)) return;
    const to = markers[i + 1]?.index ?? text.length;
    add(
      from,
      to,
      ext,
      /\[markdown\]/i.test(m[0]) ||
        (pluto && /^\s*md"/.test(text.slice(from, to)))
        ? "Markdown"
        : "代码",
      id,
    );
  });
  if (pluto && order.length) {
    const rank = new Map(order.map((id, i) => [id, i]));
    cells.sort(
      (a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity),
    );
  }
  return cells;
}
