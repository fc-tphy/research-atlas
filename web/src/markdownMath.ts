import katex from "katex";
import type { MarkdownIt } from "markdown-it";

// Only recognize environments that KaTeX can typeset by themselves. In
// particular, LaTeX document examples are not automatically math.
const environment =
  /\\begin\{((?:align|alignat|gather|equation)\*?|aligned|alignedat|gathered|split|[pbBvV]?matrix\*?|smallmatrix|array|[dr]?cases)\}/y;

function formulaAt(
  src: string,
  pos: number,
  limit: number,
  streaming: boolean,
) {
  let close: string,
    start = pos + 2,
    display = true;
  if (src.startsWith("\\[", pos)) close = "\\]";
  else if (src.startsWith("\\(", pos)) {
    close = "\\)";
    display = false;
  } else if (src.startsWith("$$", pos)) close = "$$";
  else if (src[pos] === "$" && !/\s/.test(src[pos + 1])) {
    close = "$";
    display = false;
    start = pos + 1;
  } else if (src.startsWith("\\begin{", pos)) {
    environment.lastIndex = pos;
    const match = environment.exec(src);
    if (!match) return;
    close = "\\end{" + match[1] + "}";
    start = pos;
  } else return;

  for (let i = start; i < limit; i++) {
    if (src[i] === "`" && !display) return;
    if (src.startsWith(close, i) && i + close.length <= limit) {
      // Don't interpret two prices in a sentence as a formula.
      if (close === "$" && (/\s/.test(src[i - 1]) || /\d/.test(src[i + 1])))
        return;
      const end = i + close.length;
      const tex = src.slice(start, start === pos ? end : i).trim();
      if (tex) return { tex, end, display, pending: false };
      return;
    }
    if (
      src[i] === "\n" &&
      (close === "$" || /^ {0,3}(?:```|~~~)/.test(src.slice(i + 1, i + 7)))
    )
      return;
    if (src[i] === "\\") {
      if (close === "\\]" && src[i + 1] === "[") return;
      i++; // Includes escaped dollars and the two backslashes in a matrix row break.
    }
  }
  if (streaming && close !== "$")
    return { tex: "", end: limit, display, pending: true };
}

type Escape = (s: string) => string;

function typeset(
  tex: string,
  display: boolean,
  escape: Escape,
  source: string,
) {
  try {
    // Cross-reference labels are document metadata, not visible math.
    const html = katex.renderToString(
      tex.replace(/\\label\s*\{[^{}]*\}/g, ""),
      {
        displayMode: display,
        throwOnError: false,
        trust: false,
        maxSize: 10,
        maxExpand: 1000,
      },
    );
    // Keep the original delimiters available for quoting even after the
    // sanitizer removes MathML annotations. Do not wrap note citations.
    return html.replace(
      /^<span\b/,
      () => '<span data-atlas-tex="' + escape(source) + '"',
    );
  } catch {
    // Deeply nested or malformed input should never take down the transcript.
    return escape(source);
  }
}

export function markdownMath(md: MarkdownIt) {
  // A line containing just '=' is a Setext heading underline to Markdown.
  // Reserve the whole formula before headings, lists or rules can split it.
  // Use getLines so list indentation and blockquote prefixes stay out of TeX.
  md.block.ruler.before(
    "lheading",
    "atlas_math_block",
    (state, start, end, silent) => {
      const pos = state.bMarks[start] + state.tShift[start];
      const line = state.src.slice(pos, state.eMarks[start]);
      let formula: ReturnType<typeof formulaAt>,
        next = pos;
      for (const match of line.matchAll(/\\\[|\$\$|\\begin\{|\\\(|\\\\|`/g)) {
        if (pos + match.index < next) continue;
        if (match[0] === "`") return false;
        if (match[0] === "\\\\") continue;
        const found = formulaAt(
          state.src,
          pos + match.index,
          state.eMarks[end - 1],
          !!state.env?.streaming,
        );
        if (found) next = found.end;
        if (found && found.end > state.eMarks[start]) {
          formula = found;
          break;
        }
      }
      if (!formula) return false;
      if (silent) return true;
      let after = start + 1;
      while (after < end && state.eMarks[after - 1] < formula.end) after++;
      state.line = after;
      const open = state.push("paragraph_open", "p", 1);
      open.map = [start, after];
      const inline = state.push("inline", "", 0);
      inline.map = open.map;
      inline.children = [];
      inline.content = state
        .getLines(start, after, state.blkIndent, false)
        .trim();
      state.push("paragraph_close", "p", -1);
      return true;
    },
    { alt: ["paragraph", "reference"] },
  );

  md.inline.ruler.before("escape", "atlas_math", (state, silent) => {
    const formula = formulaAt(
      state.src,
      state.pos,
      state.posMax,
      !!state.env?.streaming,
    );
    if (!formula) return false;
    if (!silent) {
      const token = state.push("atlas_math", "", 0);
      token.content = formula.tex;
      token.meta = {
        display: formula.display,
        pending: formula.pending,
        source: state.src.slice(state.pos, formula.end),
      };
    }
    state.pos = formula.end;
    return true;
  });
  md.renderer.rules.atlas_math = (tokens, i) => {
    const { content, meta } = tokens[i];
    return meta.pending
      ? '<span class="math-pending">…</span>'
      : typeset(
          content,
          !!meta.display,
          md.utils.escapeHtml,
          String(meta.source),
        );
  };
  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, i, options, env, self) => {
    if (tokens[i].info.trim() !== "math") return fence(tokens, i, options, env, self);
    const body = tokens[i].content.trim();
    const formula = formulaAt(body, 0, body.length, false);
    const tex = formula?.end === body.length ? formula.tex : body;
    return (
      "<p" + self.renderAttrs(tokens[i]) + ">" +
      typeset(tex, true, md.utils.escapeHtml, "\\[" + tex + "\\]") +
      "</p>\n"
    );
  };
}

// Preserve literal messages and citation metadata. Table and tab titles
// must stay inline even when their source uses display delimiters.
export function plainMath(text: string, escape: Escape, inline = false) {
  let html = "",
    from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`" || text.startsWith("~~~", i)) {
      let j = i + 1;
      while (text[j] === text[i]) j++;
      const end = text.indexOf(text.slice(i, j), j);
      if (end < 0) break;
      i = end + (j - i) - 1;
      continue;
    }
    if (text[i] !== "\\" && text[i] !== "$") continue;
    const formula = formulaAt(text, i, text.length, false);
    if (formula) {
      html +=
        escape(text.slice(from, i)) +
        typeset(
          formula.tex,
          formula.display && !inline,
          escape,
          text.slice(i, formula.end),
        );
      from = formula.end;
      i = from - 1;
    } else if (text[i] === "\\") i++;
  }
  return html + escape(text.slice(from));
}
